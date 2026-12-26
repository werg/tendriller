// Media on the page log: the owner's content.* extensions and the lazy-media helpers over them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentExtensions } from '../../session/log-admission.ts';
import { putMedia, mediaStatus, retryMedia, releaseMedia, getMediaBytes, type MediaSession } from '../../docs/tutorial/shared/helpers/lazy-media.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

interface StoredRef {
  hash: string;
  size: number;
  mediaType?: string;
}

type RefTarget = StoredRef | string | null | undefined;

interface FakeMediaApp {
  syncs: number;
  status: { canAuthor: boolean; syncError: string | null };
  content: {
    unpublished: number;
    put: (bytes: Uint8Array, options: { mediaType?: string }) => Promise<StoredRef>;
    get: (target: RefTarget) => Promise<Uint8Array | null>;
    has: (target: RefTarget) => Promise<boolean>;
    pin: (target: RefTarget) => Promise<void>;
    unpin: (target: RefTarget) => Promise<void>;
  };
  sync: () => Promise<void>;
  pinned: Set<string>;
}

const targetKey = (target: RefTarget): string => (typeof target === 'string' ? target : (target?.hash ?? ''));

function fakeApp(): FakeMediaApp {
  const held = new Map<string, Uint8Array>();
  const pinned = new Set<string>();
  const app: FakeMediaApp = {
    syncs: 0,
    status: { canAuthor: true, syncError: null },
    content: {
      unpublished: 0,
      async put(bytes: Uint8Array, options: { mediaType?: string }) {
        const ref: StoredRef = { hash: String(held.size).padStart(64, '0'), size: bytes.byteLength, mediaType: options.mediaType };
        held.set(ref.hash, bytes);
        app.content.unpublished++;
        return ref;
      },
      async get(target: RefTarget) { return held.get(targetKey(target)) ?? null; },
      async has(target: RefTarget) { return held.has(targetKey(target)); },
      async pin(target: RefTarget) { pinned.add(targetKey(target)); },
      async unpin(target: RefTarget) { pinned.delete(targetKey(target)); },
    },
    async sync() {
      app.syncs++;
      if (!app.status.syncError) app.content.unpublished = 0;
    },
    pinned,
  };
  return app;
}

/** A page session as the page sees it: content plus the owner's extensions. */
function pageSession(app: FakeMediaApp): MediaSession {
  const { methods } = contentExtensions(app as unknown as Parameters<typeof contentExtensions>[0]);
  return fake<MediaSession>({
    content: app.content as unknown as MediaSession['content'],
    extensions: {
      call: (name: string, args: unknown[] = []) => {
        const fn = (methods as Record<string, (...params: unknown[]) => unknown>)[name];
        return Promise.resolve(fn(...args));
      },
    },
  });
}

// Stand-ins holding only what the helper reads
const partial = <T>(value: unknown): T => value as T;

test('a put is saved here until the log service has it; retry syncs; release unpins here', async () => {
  const app = fakeApp();
  const session = pageSession(app);
  const media = await putMedia(session, new TextEncoder().encode('photo'), { mediaType: 'image/png', name: 'a.png', pin: true });
  assert.equal(media.visibility, 'private');
  assert.equal(await mediaStatus(session, media), 'saved-locally');
  assert.equal(await retryMedia(session, media), 'available');
  assert.equal(app.syncs, 1);
  assert.deepEqual([...present(await getMediaBytes(session, media))], [...new TextEncoder().encode('photo')]);
  assert.equal(app.pinned.size, 1);
  assert.equal(await releaseMedia(session, media), true);
  assert.equal(app.pinned.size, 0);
});

test('a refused sync reports storage or access; content this device lacks is unconfirmed', async () => {
  const app = fakeApp();
  const session = pageSession(app);
  const media = await putMedia(session, new Uint8Array([1, 2, 3]));
  app.status.syncError = 'insufficient_storage: page storage quota exceeded';
  assert.equal(await retryMedia(session, media), 'storage-full');
  app.status.syncError = 'forbidden';
  app.status.canAuthor = false;
  assert.equal(await mediaStatus(session, media), 'access-required');
  assert.equal(await mediaStatus(session, partial<Parameters<typeof mediaStatus>[1]>({ v: 1, ref: { hash: 'f'.repeat(64) } })), 'unconfirmed');
  // A session without the owner's extensions cannot say, rather than guess
  assert.equal(await mediaStatus({ extensions: { call: async () => { throw Error('unknown method'); } } }, media), 'unconfirmed');
});
