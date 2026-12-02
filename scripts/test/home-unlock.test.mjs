import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveKeyringKeys,
  HOME_KEYRING_LABEL,
  keyringMemberRecord,
  keyringScopeOf,
} from '../../session/keyring.mjs';
import {
  attachHomeUnlockResponder,
  buildHomeBounceUrl,
  tryHomeUnlock,
} from '../../session/home-unlock.mjs';

const LOG_A = 'a'.repeat(64);
const newSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');

test('a child Home credential enrolls a reader-only keyring', async () => {
  const keys = await deriveKeyringKeys(Buffer.from(newSecret(), 'hex'), LOG_A);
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
  const pageSecret = newSecret();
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

  const responder = attachHomeUnlockResponder({ getPageSecret: (origin, logId) => origin === childOrigin && logId === LOG_A ? pageSecret : null, targetWindow: homeWin });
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
    assert.equal(receivedSecret, pageSecret);
  } finally {
    responder.close();
  }
});

test('top-level #fragment bounce unlocks allowlisted pages without touching any server and strips fragment', async () => {
  const pageSecret = newSecret();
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
    getPageSecret: (origin, logId) => origin === childOrigin && logId === LOG_A ? pageSecret : null,
    isAllowedOrigin: origin => origin === childOrigin,
  });
  const handled = await responder.handleBounceHash(new URL(bounceUrl).hash);
  assert.equal(handled.handled, true);
  assert.ok(handled.redirectUrl?.startsWith(`${childOrigin}/#home-unlock=`), 'reply travels strictly in URL fragment');

  // Unlisted origin is denied cleanly
  const denied = await attachHomeUnlockResponder({ getPageSecret: (origin, logId) => origin === childOrigin && logId === LOG_A ? pageSecret : null, isAllowedOrigin: () => false })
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
  assert.equal(unlockedSecret, pageSecret);
  assert.equal(replacedUrl, '/', 'fragment stripped immediately from browser history');
});
