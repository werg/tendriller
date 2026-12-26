import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import { createServerlessHostAdapter, createTransactionalBytesStore } from '../../contract/serverless.ts';
import type {
  ServerlessBytes,
  ServerlessOwnerLock,
  ServerlessStorageCondition,
  ServerlessStorageMutation,
  ServerlessStorageWriteOptions,
  TransactionalStorageBackend,
} from '../../contract/serverless-types.mjs';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

// Private fields make a lost backend receiver fail instead of silently using
// another store. All compare-and-mutate work is done by the public SQLite store.
class Backend implements TransactionalStorageBackend {
  #store: NativeBytesStore;
  batches: { condition: ServerlessStorageCondition; changes: readonly ServerlessStorageMutation[]; options?: ServerlessStorageWriteOptions }[] = [];
  constructor(store: NativeBytesStore) { this.#store = store; }
  get(key: string) { return this.#store.get(key); }
  put(key: string, value: ServerlessBytes, _options?: ServerlessStorageWriteOptions) {
    return this.#store.put(key, value instanceof Uint8Array ? value : new Uint8Array(value));
  }
  conditionalBatch(condition: ServerlessStorageCondition, changes: readonly ServerlessStorageMutation[], options?: ServerlessStorageWriteOptions) {
    this.batches.push({ condition, changes, options });
    return this.#store.conditionalBatch(condition, changes);
  }
  async list() { return new Map((await this.#store.entries()).map(({ key, value }) => [key, value])); }
}

async function fixture(t: TestContext, options?: Parameters<typeof NativeBytesStore.open>[1]) {
  const directory = ownedTempDir('serverless-atomic-');
  const stores: NativeBytesStore[] = [];
  const path = join(directory, 'bytes.sqlite');
  t.after(async () => {
    for (const store of stores) await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const open = async () => {
    const native = await NativeBytesStore.open(path, options);
    stores.push(native);
    return { native, backend: new Backend(native) };
  };
  return { ...await open(), open };
}

function mutex(): ServerlessOwnerLock {
  let tail: Promise<unknown> = Promise.resolve();
  return (_id, work) => {
    const next = tail.then(work, work);
    tail = next.catch(() => {});
    return next;
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('serverless atomic batches preserve namespaces, arbitrate conflicts and roll back failed SQLite transactions', async t => {
  const f = await fixture(t, { quotaBytes: 64 });
  const one = createTransactionalBytesStore(f.backend);
  const two = createTransactionalBytesStore(f.backend);
  await one.put('a/old', Uint8Array.of(9));
  await one.put('b/revision', Uint8Array.of(7));
  const attempts = [1, 2].map(value => [
    { key: 'a/revision', value: Uint8Array.of(value) },
    { key: 'a/payload', value: Uint8Array.of(value + 40) },
    { key: 'a/old', value: null },
  ]);
  const results = await Promise.all([one, two].map((store, index) => store.conditionalBatch!(
    { key: 'a/revision', expected: null },
    attempts[index],
    { durability: 'strict' },
  )));
  assert.equal(results.filter(Boolean).length, 1, 'one exact absent-value predicate wins');
  const winner = results.indexOf(true) + 1;
  assert.deepEqual(await one.get('a/revision'), Uint8Array.of(winner));
  assert.deepEqual(await one.get('a/payload'), Uint8Array.of(winner + 40));
  assert.equal(await one.get('a/old'), null);
  assert.deepEqual(await one.get('b/revision'), Uint8Array.of(7), 'the adapter never rewrites another namespace');
  const before = await one.entries!();
  assert.equal(await two.conditionalBatch!({ key: 'a/revision', expected: null }, [
    { key: 'a/payload', value: null },
    { key: 'b/revision', value: Uint8Array.of(8) },
  ]), false);
  assert.deepEqual(await one.entries!(), before, 'a stale predicate changes no row');
  await assert.rejects(one.conditionalBatch!({ key: 'a/revision', expected: Uint8Array.of(winner) }, [
    { key: 'a/payload', value: null },
    { key: 'a/new', value: new Uint8Array(65) },
  ]), /BYTES_STORE_QUOTA_EXCEEDED/);
  assert.deepEqual(await one.entries!(), before, 'a failed SQLite transaction retains both existing rows and usage');
  const calls = f.backend.batches.length;
  await assert.rejects(one.conditionalBatch!({ key: 'a/revision', expected: null }, [
    { key: 'same', value: null },
    { key: 'same', value: Uint8Array.of(1) },
  ]), { code: 'BYTES_STORE_DUPLICATE_KEY' });
  await assert.rejects(one.conditionalBatch!(
    { key: 'a/revision', expected: null },
    Array.from({ length: 129 }, (_, index) => ({ key: String(index), value: null })),
  ), { code: 'BYTES_STORE_BATCH_LIMIT' });
  assert.equal(f.backend.batches.length, calls, 'invalid batches never reach a storage transaction');
  await f.native.close();
  const reopened = createTransactionalBytesStore((await f.open()).backend);
  assert.deepEqual(await reopened.entries!(), before, 'the committed winner and rollback survive reopening SQLite');
});

test('public serverless storage captures byte predicates, mutations and durability before waiting for its owner lock', async t => {
  const f = await fixture(t);
  await f.backend.put('scope/revision', Uint8Array.of(4));
  const lockEntered = deferred();
  const release = deferred();
  const adapter = createServerlessHostAdapter(fake({
    applicationId: 'ab'.repeat(32),
    storage: f.backend,
    withLock: mutex(),
    retainTask: () => {},
    authorize: () => true,
    openSession: async () => fake({ session: {} }),
  }));
  const holder = adapter.withActiveSession(undefined, async () => { lockEntered.resolve(); await release.promise; });
  await lockEntered.promise;
  const condition = { key: 'scope/revision', expected: Uint8Array.of(4) };
  const changes = [{ key: 'scope/revision', value: Uint8Array.of(5) }, { key: 'scope/data', value: Uint8Array.of(6) }];
  const options: { durability: 'strict' | 'relaxed' } = { durability: 'strict' };
  const writing = adapter.store.conditionalBatch!(condition, changes, options);
  condition.expected[0] = 90;
  condition.key = 'other/revision';
  changes[0].value[0] = 91;
  changes[1].key = 'other/data';
  changes.push({ key: 'injected', value: Uint8Array.of(92) });
  options.durability = 'relaxed';
  release.resolve();
  await holder;
  assert.equal(await writing, true);
  assert.deepEqual(await adapter.store.entries!(), [
    { key: 'scope/data', value: Uint8Array.of(6) },
    { key: 'scope/revision', value: Uint8Array.of(5) },
  ]);
  assert.deepEqual(f.backend.batches[0].condition, { key: 'scope/revision', expected: Uint8Array.of(4) });
  assert.deepEqual(f.backend.batches[0].options, { durability: 'strict' });
});

test('a serverless-backed private CAS persists an exact scope grant and withholds it from another log', async t => {
  const f = await fixture(t);
  const store = createTransactionalBytesStore(f.backend);
  const source = new ContentAddressedStore({ store, scope: 'aa'.repeat(32) });
  const bytes = new TextEncoder().encode('private retained content');
  const hash = await source.put(bytes, [], 'private');
  assert.deepEqual((await source.get(hash, 'private'))?.bytes, bytes);
  assert.equal(await new ContentAddressedStore({ store, scope: 'bb'.repeat(32) }).get(hash, 'private'), null);
  await f.native.close();
  const restored = createTransactionalBytesStore((await f.open()).backend);
  assert.deepEqual((await new ContentAddressedStore({ store: restored, scope: 'aa'.repeat(32) }).get(hash, 'private'))?.bytes, bytes);
  assert.equal(await new ContentAddressedStore({ store: restored, scope: 'bb'.repeat(32) }).get(hash, 'private'), null);
});
