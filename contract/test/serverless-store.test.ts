import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServerlessHostAdapter, createTransactionalBytesStore } from '../serverless.ts';
import type { ServerlessOwnerLock } from '../serverless.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
const bytes = (value: number): Uint8Array<ArrayBuffer> => Uint8Array.of(value);

// A real transaction boundary: failed comparisons and later SQL failures roll back every row.
class SqlBytesBackend {
  db = new DatabaseSync(':memory:');
  calls: { condition: { key: string; expected: Uint8Array | null }; changes: readonly { key: string; value: Uint8Array | null }[]; options?: { durability?: 'strict' | 'relaxed' } }[] = [];
  lostReply?: Error;
  onBatch?: () => void;

  constructor() {
    this.db.exec("CREATE TABLE bytes (key TEXT PRIMARY KEY CHECK(key != 'reject'), value BLOB NOT NULL)");
  }

  value(key: string): Uint8Array<ArrayBuffer> | null {
    return (this.db.prepare('SELECT value FROM bytes WHERE key=?').get(key)?.value ?? null) as Uint8Array<ArrayBuffer> | null;
  }

  async get(key: string) { return this.value(key); }
  async put(key: string, value: Uint8Array) { this.db.prepare('INSERT OR REPLACE INTO bytes VALUES (?,?)').run(key, value); }
  async list() {
    return new Map(
      this.db.prepare('SELECT key,value FROM bytes ORDER BY key').all()
        .map(row => [String(row.key), row.value as Uint8Array<ArrayBuffer>]),
    );
  }
  async keys(prefix = '') {
    return this.db.prepare('SELECT key FROM bytes ORDER BY key').all()
      .map(row => String(row.key))
      .filter(key => key.startsWith(prefix));
  }
  async delete(key: string) { this.db.prepare('DELETE FROM bytes WHERE key=?').run(key); }
  async deleteMany(keys: readonly string[]) { for (const key of keys) await this.delete(key); }

  async conditionalBatch(
    condition: { key: string; expected: Uint8Array | null },
    changes: readonly { key: string; value: Uint8Array | null }[],
    options?: { durability?: 'strict' | 'relaxed' },
  ): Promise<boolean> {
    this.calls.push({ condition, changes, options });
    this.onBatch?.();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.value(condition.key);
      if (!((current === null && condition.expected === null) || (current !== null && condition.expected !== null && Buffer.from(current).equals(Buffer.from(condition.expected))))) {
        this.db.exec('ROLLBACK');
        return false;
      }
      for (const { key, value } of changes) {
        if (value === null) this.db.prepare('DELETE FROM bytes WHERE key=?').run(key);
        else this.db.prepare('INSERT OR REPLACE INTO bytes VALUES (?,?)').run(key, value);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (this.lostReply) throw this.lostReply;
    return true;
  }

  close() { this.db.close(); }
}

function adapter(backend: SqlBytesBackend, extra: Record<string, unknown> = {}) {
  let tail: Promise<unknown> = Promise.resolve();
  const withLock: ServerlessOwnerLock = (_id, work) => {
    const next = tail.then(work, work);
    tail = next.catch(() => {});
    return next;
  };
  return createServerlessHostAdapter({
    applicationId: 'a'.repeat(64),
    storage: backend,
    authorize: () => true,
    retainTask: () => {},
    withLock,
    openSession: fake(async () => ({ session: {} })),
    ...extra,
  });
}

test('serverless store preserves one real conditional transaction across competing wrappers', async t => {
  const backend = new SqlBytesBackend();
  t.after(() => backend.close());
  const first = createTransactionalBytesStore(backend);
  const second = createTransactionalBytesStore(backend);
  await first.put('obsolete', bytes(9));
  const outcomes = await Promise.all([
    first.conditionalBatch!({ key: 'revision', expected: null }, [{ key: 'revision', value: bytes(1) }, { key: 'cas/private', value: bytes(7) }, { key: 'obsolete', value: null }], { durability: 'strict' }),
    second.conditionalBatch!({ key: 'revision', expected: null }, [{ key: 'revision', value: bytes(2) }, { key: 'foreign', value: bytes(8) }]),
  ]);
  assert.deepEqual(outcomes, [true, false]);
  assert.equal(backend.calls.length, 2);
  assert.deepEqual(await first.get('revision'), bytes(1));
  assert.deepEqual(await first.get('cas/private'), bytes(7));
  assert.equal(await first.get('obsolete'), null);
  assert.equal(await first.get('foreign'), null);
  await assert.rejects(
    first.conditionalBatch!({ key: 'revision', expected: bytes(1) }, [{ key: 'partial', value: bytes(5) }, { key: 'reject', value: bytes(6) }]),
    /CHECK constraint failed/u,
  );
  assert.equal(await first.get('partial'), null);
  assert.deepEqual(await first.get('revision'), bytes(1));
});

test('queued public conditional writes capture all byte inputs before acquiring the owner lock', async t => {
  const backend = new SqlBytesBackend();
  t.after(() => backend.close());
  await backend.put('revision', bytes(1));
  const entered = deferred();
  const release = deferred();
  let locked = false;
  let internal: { conditionalBatch?: unknown } | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const host = adapter(backend, {
    withLock: ((_id, work) => {
      const next = tail.then(async () => {
        assert.equal(locked, false);
        locked = true;
        try { return await work(); } finally { locked = false; }
      });
      tail = next.catch(() => {});
      return next;
    }) satisfies ServerlessOwnerLock,
    openSession: async ({ store }: { store: { conditionalBatch?: unknown } }) => { internal = store; return { session: {} }; },
  });
  backend.onBatch = () => assert.equal(locked, true);
  const holding = host.withActiveSession(undefined, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const expected = bytes(1);
  const value = bytes(2);
  const condition = { key: 'revision', expected };
  const changes = [{ key: 'revision', value }];
  const options: { durability: 'strict' | 'relaxed' } = { durability: 'strict' };
  let committing: Promise<boolean>;
  try {
    committing = host.store.conditionalBatch!(condition, changes, options);
    expected[0] = 99;
    value[0] = 99;
    condition.key = 'wrong';
    changes.push({ key: 'reject', value: bytes(1) });
    options.durability = 'relaxed';
  } finally {
    release.resolve();
    await holding;
  }
  assert.equal(await committing, true);
  assert.equal(typeof internal?.conditionalBatch, 'function');
  assert.equal(backend.calls.length, 1);
  assert.deepEqual(await host.store.get('revision'), bytes(2));
  assert.deepEqual(backend.calls[0]?.options, { durability: 'strict' });
});

test('a committed conditional write with a lost reply is not retried or converted to a failed comparison', async t => {
  const backend = new SqlBytesBackend();
  t.after(() => backend.close());
  backend.lostReply = new Error('committed reply lost');
  const store = createTransactionalBytesStore(backend);
  await assert.rejects(store.conditionalBatch!({ key: 'revision', expected: null }, [{ key: 'revision', value: bytes(1) }]), error => error === backend.lostReply);
  assert.equal(backend.calls.length, 1);
  assert.deepEqual(await store.get('revision'), bytes(1));
});

test('enumeration and eviction capabilities remain available through the public owner lock', async t => {
  const backend = new SqlBytesBackend();
  t.after(() => backend.close());
  const host = adapter(backend);
  await host.store.put('cas/z', bytes(2));
  await host.store.put('cas/a', bytes(1));
  await host.store.put('metadata', bytes(3));
  assert.deepEqual(await host.store.keys!('cas/'), ['cas/a', 'cas/z']);
  const snapshot = await host.store.entries!();
  snapshot[0]!.value[0] = 99;
  assert.deepEqual(await host.store.get('cas/a'), bytes(1));
  await host.store.delete!('metadata', { durability: 'strict' });
  await host.store.deleteMany!(['cas/a', 'cas/z']);
  assert.deepEqual(await host.store.keys!(), []);
  assert.deepEqual(await host.store.entries!(), []);
});
