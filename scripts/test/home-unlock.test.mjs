import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveKeyringKeys,
  HOME_KEYRING_LABEL,
  keyringMemberRecord,
  keyringScopeOf,
} from '../../session/keyring.mjs';
import {
  attachChildHomeUnlock,
  attachHomeUnlockResponder,
  buildHomeBounceUrl,
  takeHomeUnlockFragment,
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

test('unavailable access can request Home recovery without treating the opener as an admission grant', async t => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const homeOrigin = 'https://home.example';
  const listeners = new Set(), requests = [], unlocks = [];
  const home = { postMessage(data, origin) { assert.equal(origin, homeOrigin); requests.push(data); } };
  const child = {
    opener: home, document: { referrer: homeOrigin + '/' },
    addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
  };
  const identity = { logId: LOG_A, publicKey: 'b'.repeat(3904), wrapKey: 'c'.repeat(2432) };
  let emitAdmission;
  const session = { signal: lifetime.signal, extensions: {
    subscribe(listener) { emitAdmission = listener; return () => {}; },
    async call(name, args) {
      if (name === 'admission.state') return { phase: 'access-unavailable', keyrings: [] };
      if (name === 'admission.sharing.identity') return identity;
      assert.equal(name, 'admission.sharing.unlock');
      unlocks.push(args);
    },
  } };
  attachChildHomeUnlock(session, child);
  await tick();
  assert.equal(requests.length, 0, 'unavailable access alone cannot bypass the Home keyring guard');
  emitAdmission({ topic: 'admission', state: { phase: 'access-unavailable', keyrings: [{ scope: 'home' }] } });
  await tick();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].device, { publicKey: identity.publicKey, wrapKey: identity.wrapKey });
  assert.deepEqual(unlocks, [], 'an opener and a request confer no access');

  const packet = { id: 'fresh-proof' }, custodyPacket = { id: 'current-custody' };
  const data = { ...requests[0], type: 'admission', secret: newSecret(), source: 'd'.repeat(64),
    generation: 'e'.repeat(32), packet, custodyPacket };
  for (const listener of listeners) listener({ source: home, origin: 'https://foreign.example', data });
  await tick();
  assert.deepEqual(unlocks, []);
  for (const listener of listeners) listener({ source: home, origin: homeOrigin, data });
  await tick();
  assert.deepEqual(unlocks, [[{ secret: data.secret, source: data.source, generation: data.generation, packet, custodyPacket }]],
    'the controller must still verify the complete source and custody evidence');
  lifetime.abort();
  assert.equal(listeners.size, 0);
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

test('browser-to-browser #home-enroll= enrolls a child page keyring from Home and refuses non-administrators', async () => {
  const pageSecret = newSecret();
  const custody={source:'b'.repeat(64),group:'c'.repeat(64),exportName:'custody-test',packet:{certificate:{},casNodes:[]}};
  const childOrigin = 'https://notes-abcd.tendriller.site';
  const homeOrigin = 'https://home-1234.tendriller.site';
  let senderOrigin = homeOrigin;
  const homeListeners = new Set();
  const childListeners = new Set();
  let openedUrl = '';
  let replacedUrl = null;
  let closedByChild = false;

  const childWin = {
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState: (_s, _t, url) => { replacedUrl = url; } },
    addEventListener(_t, fn) { childListeners.add(fn); },
    removeEventListener(_t, fn) { childListeners.delete(fn); },
    close() { closedByChild = true; },
    confirm(message) { assert.match(message,/manage this page’s devices and recovery keys/); return true; },
    postMessage(data, targetOrigin) {
      assert.equal(targetOrigin, childOrigin);
      for (const fn of childListeners) fn({ origin: senderOrigin, source: homeWin, data });
    },
  };
  const homeWin = {
    location: { origin: homeOrigin },
    open(url) {
      openedUrl = url;
      childWin.location.hash = new URL(url).hash;
      return childWin;
    },
    addEventListener(_t, fn) { homeListeners.add(fn); },
    removeEventListener(_t, fn) { homeListeners.delete(fn); },
    postMessage(data, targetOrigin) {
      assert.equal(targetOrigin, senderOrigin);
      for (const fn of homeListeners) fn({ origin: childOrigin, source: childWin, data });
    },
  };
  childWin.opener = homeWin;

  const responder = attachHomeUnlockResponder({ getPageSecret: () => null, targetWindow: homeWin });
  try {
    // 1. Administrator child page accepts enrollment and returns enrolled keyring info
    const enrollPromise = responder.enrollPage(`${childOrigin}/`, { logId: LOG_A, secret: pageSecret, source:custody.source, custody, timeoutMs: 2000 });
    assert.ok(openedUrl.startsWith(`${childOrigin}/#home-enroll=`), 'opens child with #home-enroll= fragment');

    const captured = takeHomeUnlockFragment(childWin);
    assert.ok(captured?.startsWith('#home-enroll='), 'captures #home-enroll= fragment');
    assert.equal(replacedUrl, '/', 'scrubs #home-enroll= fragment before app startup');

    let enrolledArgs = null;
    const childSession = {
      extensions: {
        subscribe() { return () => {}; },
        async call(name, args) {
          if (name === 'admission.state') return { phase: 'admitted', logId: LOG_A, administrator: true };
          if (name === 'admission.keyring.enroll') {
            enrolledArgs = args;
            return { keyring: 'f'.repeat(3904) };
          }
          return {};
        },
      },
    };
    attachChildHomeUnlock(childSession, childWin, captured);
    const res = await enrollPromise;
    assert.equal(res.keyring, 'f'.repeat(3904));
    assert.equal(enrolledArgs?.[0], pageSecret);
    assert.deepEqual(enrolledArgs?.[1], { scope: 'home', custody });

    // An attacker-controlled opener/root cannot enroll a signed-in administrator silently.
    senderOrigin='https://unrelated-attacker.example';
    homeWin.location.origin=senderOrigin;
    childWin.confirm=message=>{assert.ok(message.includes(senderOrigin));return false;};
    const declined=responder.enrollPage(`${childOrigin}/`,{logId:LOG_A,secret:newSecret(),source:custody.source,custody,timeoutMs:2000});
    const declinedFragment=takeHomeUnlockFragment(childWin);
    enrolledArgs=null;
    attachChildHomeUnlock(childSession,childWin,declinedFragment);
    await assert.rejects(declined,/not approved/);
    assert.equal(enrolledArgs,null);

    // 2. Non-administrator child page refuses enrollment cleanly
    const enrollDeniedPromise = responder.enrollPage(`${childOrigin}/`, { logId: LOG_A, secret: pageSecret, source:custody.source, custody, timeoutMs: 2000 });
    const captured2 = takeHomeUnlockFragment(childWin);
    const nonAdminSession = {
      extensions: {
        subscribe() { return () => {}; },
        async call(name) {
          if (name === 'admission.state') return { phase: 'admitted', logId: LOG_A, administrator: false };
          throw new Error('must not enroll as non-admin');
        },
      },
    };
    attachChildHomeUnlock(nonAdminSession, childWin, captured2);
    await assert.rejects(enrollDeniedPromise, /Administrator access/i);
  } finally {
    responder.close();
  }
});
