// Media on the page log: the owner's content.* extensions and the lazy-media helpers over them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentExtensions } from '../../session/log-admission.mjs';
import { putMedia, mediaStatus, retryMedia, releaseMedia, getMediaBytes, whenNearScreen } from '../../docs/tutorial/shared/helpers/lazy-media.mjs';
import { fake } from './helpers/fake.mjs';

function fakeApp() {
  const held = new Map(), pinned = new Set();
  const app = {
    syncs: 0, status: { canAuthor: true, syncError: null },
    content: {
      unpublished: 0,
      async put(bytes, options) { const ref = { hash: String(held.size).padStart(64, '0'), size: bytes.byteLength, mediaType: options.mediaType }; held.set(ref.hash, bytes); app.content.unpublished++; return ref; },
      async get(target) { return held.get(target?.hash ?? target) ?? null; },
      async has(target) { return held.has(target?.hash ?? target); },
      async pin(target) { pinned.add(target?.hash ?? target); },
      async unpin(target) { pinned.delete(target?.hash ?? target); },
    },
    async sync() { app.syncs++; if (!app.status.syncError) app.content.unpublished = 0; },
    pinned,
  };
  return app;
}
/** A page session as the page sees it: content plus the owner's extensions. */
function pageSession(app) {
  const { methods } = contentExtensions(app);
  return { content: app.content, extensions: { call: (name, args = []) => methods[name](...args) } };
}

// Stand-ins holding only what the helper reads
const partial = (/** @type {unknown} */ value) => /** @type {any} any: a deliberately partial fake */ (value);

test('a put is saved here until the log service has it; retry syncs; release unpins here', async () => {
  const app = fakeApp(), session = pageSession(app);
  const media = await putMedia(session, new TextEncoder().encode('photo'), { mediaType: 'image/png', name: 'a.png', pin: true });
  assert.deepEqual({ v: media.v, visibility: media.visibility, bytes: media.bytes, name: media.name }, { v: 1, visibility: 'private', bytes: 5, name: 'a.png' });
  assert.equal(Object.hasOwn(media, 'attachmentId'), false);
  assert.equal(await mediaStatus(session, media), 'saved-locally');
  assert.equal(await retryMedia(session, media), 'available');
  assert.equal(app.syncs, 1);
  assert.deepEqual([...await getMediaBytes(session, media)], [...new TextEncoder().encode('photo')]);
  assert.equal(app.pinned.size, 1);
  assert.equal(await releaseMedia(session, media), true);
  assert.equal(app.pinned.size, 0);
});

test('a refused sync reports storage or access; content this device lacks is unconfirmed', async () => {
  const app = fakeApp(), session = pageSession(app);
  const media = await putMedia(session, new Uint8Array([1, 2, 3]));
  app.status.syncError = 'insufficient_storage: page storage quota exceeded';
  assert.equal(await retryMedia(session, media), 'storage-full');
  app.status.syncError = 'forbidden'; app.status.canAuthor = false;
  assert.equal(await mediaStatus(session, media), 'access-required');
  assert.equal(await mediaStatus(session, partial({ v: 1, ref: { hash: 'f'.repeat(64) } })), 'unconfirmed');
  // A session without the owner's extensions cannot say, rather than guess
  assert.equal(await mediaStatus({ extensions: { call: async () => { throw Error('unknown method'); } } }, media), 'unconfirmed');
});

test('a card fetches its media only when it nears the screen, once, and not after it is gone', async () => {
  const observers = [];
  globalThis.IntersectionObserver = fake(class { constructor(callback, options) { this.callback = callback; this.options = options; this.on = true; observers.push(this); } observe() {} disconnect() { this.on = false; } });
  try {
    const loads = [];
    whenNearScreen(partial({ id: 'card-1' }), () => loads.push('card-1'));
    const stop = whenNearScreen(partial({ id: 'card-2' }), () => loads.push('card-2'));
    assert.equal(observers[0].options.rootMargin, '200px');
    await Promise.resolve();
    assert.deepEqual(loads, [], 'a rendered card far down the list fetches nothing');
    observers[0].callback([{ isIntersecting: false }]);
    await Promise.resolve();
    assert.deepEqual(loads, []);
    observers[0].callback([{ isIntersecting: true }]);
    observers[0].callback([{ isIntersecting: true }]);
    await Promise.resolve();
    assert.deepEqual(loads, ['card-1'], 'scrolling to the card fetches it, once');
    assert.equal(observers[0].on, false);
    stop();
    observers[1].callback([{ isIntersecting: true }]);
    await Promise.resolve();
    assert.deepEqual(loads, ['card-1'], 'a card removed before it was seen fetches nothing');
  } finally { delete globalThis.IntersectionObserver; }
});
