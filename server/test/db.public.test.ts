import { expect, it } from 'vitest';
import { Db, REQUIRED_TABLES, SCHEMA, STORAGE_SCHEMA_REVISION, StorageSchemaError } from '../src/db';
import { BASELINE_REVISION, STORAGE_MIGRATIONS, latestRevision, tablesAfter, type StorageMigration } from '../src/storage-migrations';
import { inDO } from './helpers';

const objects = (storage: DurableObjectStorage) => storage.sql.exec(
  "SELECT name,type,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name",
).toArray();

async function isolatedDatabase(test: (storage: DurableObjectStorage) => void | Promise<void>) {
  await inDO(`database-test:${crypto.randomUUID()}`, async t => {
    await t.ctx.storage.deleteAll();
    try { await test(t.ctx.storage); }
    finally { await t.ctx.storage.deleteAll(); }
  });
}

it('initializes a fresh schema and reopens matching storage without changing its schema or data', async () => {
  await isolatedDatabase(storage => {
    const db = new Db(storage);
    db.init();
    expect(db.all('SELECT id,revision FROM storage_schema')).toEqual([{ id: 1, revision: STORAGE_SCHEMA_REVISION }]);
    expect(db.all("SELECT name FROM sqlite_schema WHERE name GLOB 'v2_*' OR name GLOB 'v3_*' OR name = 'participant_records'")).toEqual([]);
    expect(db.all("SELECT name FROM sqlite_schema WHERE name IN ('command_usage','record_log','record_log_entries','application_changes','devices','events')")).toEqual([]);
    db.set('saved_work', { text: 'Keep this data' });
    db.run('INSERT INTO log_store(k,v) VALUES(?,?)', 'control', new Uint8Array([1,2,3]).buffer);
    const before = objects(storage);
    const reopened = new Db(storage);
    reopened.init();
    expect(objects(storage)).toEqual(before);
    expect(reopened.get('saved_work', null)).toEqual({ text: 'Keep this data' });
    expect(new Uint8Array(reopened.one<{ v: ArrayBuffer }>("SELECT v FROM log_store WHERE k='control'")!.v)).toEqual(new Uint8Array([1,2,3]));
  });
});

it.each(['missing identity', 'revision-5 identity', 'empty identity', 'malformed identity'])(
  'rejects existing storage with %s before schema or data mutation', async scenario => {
    await isolatedDatabase(storage => {
      storage.sql.exec('CREATE TABLE existing_work (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      storage.sql.exec('INSERT INTO existing_work(id,value) VALUES(1,?)', 'Preserve the original work');
      if (scenario === 'malformed identity') storage.sql.exec('CREATE TABLE storage_schema (unexpected TEXT)');
      else if (scenario !== 'missing identity') {
        storage.sql.exec('CREATE TABLE storage_schema (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)');
        if (scenario === 'revision-5 identity') storage.sql.exec('INSERT INTO storage_schema(id,revision) VALUES(1,5)');
      }
      const before = objects(storage);
      expect(() => new Db(storage).init()).toThrow(StorageSchemaError);
      expect(() => new Db(storage).init()).toThrow('Its data was not changed');
      expect(objects(storage)).toEqual(before);
      expect(objects(storage).some(object => object.name === 'record_log' || object.name === 'record_log_entries')).toBe(false);
      expect(storage.sql.exec('SELECT * FROM existing_work').toArray()).toEqual([{ id: 1, value: 'Preserve the original work' }]);
    });
  },
);

it('rolls back the complete fresh schema when recording its identity fails', async () => {
  await isolatedDatabase(storage => {
    const sql = new Proxy(storage.sql, { get(target, name) {
      if (name === 'exec') return (query: string, ...bindings: (string | number | null | ArrayBuffer)[]) => {
        if (query.startsWith('INSERT INTO storage_schema')) throw new Error('Injected identity write failure');
        return target.exec(query, ...bindings);
      };
      return Reflect.get(target, name, target);
    } });
    const failing = new Db({ sql, transactionSync: write => storage.transactionSync(write) });
    expect(() => failing.init()).toThrow('Injected identity write failure');
    expect(objects(storage)).toEqual([]);
    const recovered = new Db(storage);
    recovered.init();
    expect(recovered.one('SELECT revision FROM storage_schema')).toEqual({ revision: STORAGE_SCHEMA_REVISION });
  });
});

it('writes metadata only when its serialized durable value changes, including mutated cached objects', async () => {
  await isolatedDatabase(storage => {
    const cursors: { readonly rowsWritten: number }[] = [];
    const sql = new Proxy(storage.sql, { get(target, name) {
      if (name === 'exec') return (query: string, ...bindings: (string | number | null | ArrayBuffer)[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
      return Reflect.get(target, name, target);
    } });
    const db = new Db({ sql, transactionSync: write => storage.transactionSync(write) });
    db.init();
    db.set('retry', { count: 1 });
    const shared = {};
    db.cached('shared', () => shared);
    cursors.length = 0;
    for (let i = 0; i < 20; i++) db.set('retry', { count: 1 });
    expect(cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0)).toBe(0);
    expect(db.cached('shared', () => ({}))).toBe(shared);
    const value = db.get('retry', { count: 0 });
    value.count = 2;
    db.set('retry', value);
    expect(cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0)).toBeGreaterThan(0);
    expect(new Db(storage).get('retry', null)).toEqual({ count: 2 });
  });
});

it('shares a pending asynchronous read and retries it after failure', async () => {
  await isolatedDatabase(async storage => {
    const db = new Db(storage);
    const cached = db.cachedAsync<number>('identity', async () => { throw new Error('temporary failure'); });
    expect(db.cachedAsync('identity', async () => 1)).toBe(cached);
    await expect(cached).rejects.toThrow('temporary failure');
    await expect(db.cachedAsync('identity', async () => 2)).resolves.toBe(2);
  });
});

it('rejects existing storage whose revision matches but is missing core required tables', async () => {
  await isolatedDatabase(storage => {
    const db = new Db(storage);
    db.init();
    expect(REQUIRED_TABLES).toContain('log_store');
    storage.sql.exec('DROP TABLE log_store');
    expect(() => new Db(storage).init()).toThrow(StorageSchemaError);
    expect(() => new Db(storage).init()).toThrow('missing required tables (log_store)');
  });
});

it('never repairs a revision by guessing: missing tables fail closed', async () => {
  await isolatedDatabase(storage => {
    const db = new Db(storage);
    db.init();
    db.set('owner_account', 'acct_existing');
    storage.sql.exec('DROP TABLE links');
    storage.sql.exec('DROP TABLE hub_subscribers');
    const before = objects(storage);
    expect(() => new Db(storage).init()).toThrow('missing required tables (hub_subscribers, links)');
    expect(objects(storage)).toEqual(before);
  });
});

it('never changes the baseline schema: a change is a new storage migration', async () => {
  const bytes = new TextEncoder().encode(SCHEMA);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  // Pages out there were created from exactly these statements. If this fails, restore SCHEMA and add
  // a step to STORAGE_MIGRATIONS (server/src/storage-migrations.ts) instead.
  expect({ baseline: BASELINE_REVISION, schemaSha256: hex }).toEqual({
    baseline: 23,
    schemaSha256: 'b816103fd2e7fd135adede458ceb48a7a1f47835e33beadb14d9345e0d77be23',
  });
  expect(STORAGE_SCHEMA_REVISION).toBe(latestRevision(STORAGE_MIGRATIONS));
});

const after = BASELINE_REVISION;
const STEPS: readonly StorageMigration[] = [
  { revision: after + 1, summary: 'label page sessions', readableFrom: after,
    sql: "ALTER TABLE page_sessions ADD COLUMN label TEXT NOT NULL DEFAULT ''; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
    backfill: db => { for (const { hash } of db.all<{ hash: string }>('SELECT hash FROM page_sessions')) db.run('UPDATE page_sessions SET label=? WHERE hash=?', `was ${hash}`, hash); } },
  { revision: after + 2, summary: 'rename notes', readableFrom: after + 2, sql: 'ALTER TABLE notes RENAME TO remarks' },
];
/** A page of the baseline release, with work in it. */
function baselinePage(storage: DurableObjectStorage): void {
  const db = new Db(storage);
  db.init([]);
  db.set('saved_work', { text: 'Keep this data' });
  db.run('INSERT INTO log_store(k,v) VALUES(?,?)', 'control', new Uint8Array([1, 2, 3]).buffer);
  db.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('h1','acct_1','owner',9)");
}

it('upgrades a page in place, keeps its data, and ends with the schema a fresh page gets', async () => {
  let fresh: unknown;
  await isolatedDatabase(storage => { new Db(storage).init(STEPS); fresh = objects(storage); });
  await isolatedDatabase(storage => {
    baselinePage(storage);
    const db = new Db(storage);
    db.init(STEPS);
    expect(db.get('saved_work', null)).toEqual({ text: 'Keep this data' });
    expect(new Uint8Array(db.one<{ v: ArrayBuffer }>("SELECT v FROM log_store WHERE k='control'")!.v)).toEqual(new Uint8Array([1, 2, 3]));
    expect(db.all('SELECT hash,account_id,role,expires_at,label FROM page_sessions')).toEqual([{ hash: 'h1', account_id: 'acct_1', role: 'owner', expires_at: 9, label: 'was h1' }]);
    expect(db.all('SELECT * FROM storage_schema')).toEqual([{ id: 1, revision: after + 2, readable_from: after + 2 }]);
    expect(objects(storage)).toEqual(fresh);
    // Opening it again takes no step twice
    db.run("UPDATE page_sessions SET label='renamed by the owner'");
    new Db(storage).init(STEPS);
    expect(db.one('SELECT label FROM page_sessions')).toEqual({ label: 'renamed by the owner' });
  });
});

it('leaves a page exactly as it was when a step fails, and upgrades it once the step works', async () => {
  await isolatedDatabase(storage => {
    baselinePage(storage);
    const before = objects(storage);
    const failing = [STEPS[0], { ...STEPS[1], backfill: () => { throw new Error('Injected failure'); } }];
    expect(() => new Db(storage).init(failing)).toThrow('Injected failure');
    expect(objects(storage)).toEqual(before);
    expect(storage.sql.exec('SELECT * FROM storage_schema').toArray()).toEqual([{ id: 1, revision: after }]);
    expect(new Db(storage).get('saved_work', null)).toEqual({ text: 'Keep this data' });
    new Db(storage).init(STEPS);
    expect(storage.sql.exec('SELECT revision FROM storage_schema').toArray()).toEqual([{ revision: after + 2 }]);
  });
});

it('a rolled-back release opens what an additive step left, and refuses what a breaking one did', async () => {
  await isolatedDatabase(storage => {
    baselinePage(storage);
    new Db(storage).init(STEPS.slice(0, 1));
    const older = new Db(storage);
    older.init([]);
    older.run("INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES('h2','acct_2','reader',9)");
    expect(storage.sql.exec('SELECT * FROM storage_schema').toArray(), 'the older release does not relabel it').toEqual([{ id: 1, revision: after + 1, readable_from: after }]);
    new Db(storage).init(STEPS);
    const before = objects(storage);
    expect(() => new Db(storage).init(STEPS.slice(0, 1))).toThrow(`a newer release moved it to revision ${after + 2}, and this one supports ${after + 1}`);
    expect(objects(storage)).toEqual(before);
    expect(storage.sql.exec('SELECT count(*) AS n FROM page_sessions').one()).toEqual({ n: 2 });
  });
});

it('refuses steps that skip or repeat a revision, and tracks the tables they create, rename and drop', () => {
  expect(() => latestRevision([STEPS[1]])).toThrow('does not follow');
  expect(() => latestRevision([STEPS[0], STEPS[0]])).toThrow('does not follow');
  expect(() => latestRevision([{ ...STEPS[0], readableFrom: after + 5 }])).toThrow('cannot be readable from');
  const drop: StorageMigration = { revision: after + 3, summary: 'drop links', readableFrom: after + 3, sql: '-- DROP TABLE meta\nDROP TABLE links' };
  const tables = tablesAfter(SCHEMA, [...STEPS, drop]);
  expect(tables).toContain('remarks');
  expect(tables).toContain('meta');
  expect(tables).not.toContain('notes');
  expect(tables).not.toContain('links');
});

it('discards only the cached reads a write can affect and keeps metadata per key', async () => {
  await isolatedDatabase(storage => {
    const db = new Db(storage);
    db.init();
    let reads = 0;
    const control = () => db.cached('control', () => ++reads, ['log_store', 'meta:genesis']);
    const legacy = () => db.cached('legacy', () => ++reads);
    expect(control()).toBe(1);
    expect(legacy()).toBe(2);
    db.set('name', 'Before');
    expect(db.get('name', '')).toBe('Before');
    // Page traffic: access timestamps, subscribers and activity keep the control memo.
    db.set('last_access', 1);
    db.run("INSERT INTO hub_subscribers(key,kind,agent_id,conn_id,stream_id,state,created_at) VALUES('k','peer','a','c',1,'{}',1)");
    db.run("INSERT INTO activity(ts,kind,summary,source) VALUES(1,'version','v','server')");
    expect(control()).toBe(1);
    expect(db.get('name', '')).toBe('Before');
    // An undeclared read is still discarded by any write.
    expect(legacy()).toBe(3);
    // A dependency write or the named metadata key discards it.
    db.run("INSERT INTO log_store(k,v) VALUES('o',x'00')");
    expect(control()).toBe(4);
    db.set('genesis', { record: 'x' });
    expect(control()).toBe(5);
    // A raw metadata statement may touch any key.
    db.run("UPDATE meta SET v='\"After\"' WHERE k='name'");
    expect(db.get('name', '')).toBe('After');
    expect(control()).toBe(6);
    // DDL or unparsed statements discard everything.
    db.run('CREATE TABLE IF NOT EXISTS scratch (x INTEGER)');
    expect(control()).toBe(7);
  });
});

it('preloads hot metadata with one statement and reports absent keys as defaults', async () => {
  await isolatedDatabase(storage => {
    const db = new Db(storage);
    db.init();
    db.set('owner_account', 'acct');
    const statements: string[] = [];
    const counted = { transactionSync: storage.transactionSync.bind(storage), sql: { exec: (query: string, ...args: unknown[]) => { statements.push(query); return storage.sql.exec(query, ...args as []); } } } as unknown as DurableObjectStorage;
    const reopened = new Db(counted);
    reopened.init();
    statements.length = 0;
    expect(reopened.get('owner_account', null)).toBe('acct');
    expect(reopened.get('disabled', false)).toBe(false);
    expect(reopened.get('current', 0)).toBe(0);
    expect(statements).toEqual([]);
  });
});
