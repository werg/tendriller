// SQLite storage for the Tendril Durable Object (PROTOCOL section 3).

import { BASELINE_REVISION, STORAGE_MIGRATIONS, latestRevision, tablesAfter, type StorageMigration } from './storage-migrations';

/**
 * Persistent host storage identity, independent of runtime and application releases: the revision
 * `STORAGE_MIGRATIONS` leads to. Opening older storage upgrades it in place and keeps its data.
 */
export const STORAGE_SCHEMA_REVISION = 26;

/** Storage this release cannot open. Nothing in it was changed. */
export class StorageSchemaError extends Error {
  readonly code = 'storage_schema_mismatch';

  constructor(reason: string) {
    super(`Tendriller cannot open this page's storage: ${reason}. Its data was not changed.`);
    this.name = 'StorageSchemaError';
  }
}

/** The baseline schema (`BASELINE_REVISION`). It never changes: a change is a step in storage-migrations.ts. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_grants (agent_id TEXT PRIMARY KEY, handle TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '',
  public_key TEXT NOT NULL, wrap_key TEXT NOT NULL, scopes TEXT NOT NULL, revision INTEGER NOT NULL, granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hub_subscribers (key TEXT PRIMARY KEY, kind TEXT NOT NULL, agent_id TEXT NOT NULL, conn_id TEXT NOT NULL, stream_id INTEGER NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_store (k TEXT PRIMARY KEY, v BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_connections (grant_id TEXT PRIMARY KEY, handle TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '',
  public_key TEXT NOT NULL, wrapped_keys BLOB NOT NULL, label TEXT NOT NULL, capabilities TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, key TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
  label TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, created_by_agent INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS guest_accounts (account_id TEXT NOT NULL, link_id TEXT NOT NULL, approved INTEGER NOT NULL,
  created_at INTEGER NOT NULL, PRIMARY KEY (account_id, link_id));
CREATE TABLE IF NOT EXISTS versions (version INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, runtime_id TEXT NOT NULL, runtime_version TEXT NOT NULL, runtime_features TEXT NOT NULL,
  entry TEXT NOT NULL DEFAULT 'index.html', branch TEXT NOT NULL DEFAULT 'main', message TEXT, by TEXT, risk_score INTEGER NOT NULL DEFAULT 0, risk_flags TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS branch_versions (branch TEXT PRIMARY KEY, version INTEGER NOT NULL, op_id TEXT NOT NULL, finalized INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS version_files (version INTEGER NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL,
  type TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (version, path));
CREATE TABLE IF NOT EXISTS stored_files (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL, risk_score INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('writing','ready','deleting')));
CREATE TABLE IF NOT EXISTS trusted_versions (account_id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (account_id, version));
CREATE TABLE IF NOT EXISTS page_sessions (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, role TEXT NOT NULL,
  expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS visitor_signals (kind TEXT NOT NULL, value_hash TEXT NOT NULL,
  first_seen INTEGER NOT NULL, PRIMARY KEY (kind, value_hash));
CREATE INDEX IF NOT EXISTS visitor_signals_time ON visitor_signals (kind, first_seen);
CREATE TABLE IF NOT EXISTS release_events (at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS activity (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
  summary TEXT NOT NULL, by TEXT, source TEXT NOT NULL);
-- The page's Chronolog log service (server/src/log-service.ts): every record of its log, loaded
-- by key (LOG_STORAGE_SCHEMA_SQL in @chronolog/peer-session/log-service).
CREATE TABLE IF NOT EXISTS log_store (k TEXT PRIMARY KEY, v BLOB NOT NULL);
`;

export const REQUIRED_TABLES: readonly string[] = Object.freeze(tablesAfter(SCHEMA, STORAGE_MIGRATIONS));

type Bindable = string | number | null | ArrayBuffer;
const MISSING = Symbol('missing metadata');
const MAX_CACHED_ENTRIES = 256;

/**
 * Hot metadata read on nearly every page and control request. One query on
 * wake replaces a dozen point reads; values not present are remembered as
 * absent like any other metadata miss.
 */
export const PRELOADED_META_KEYS: readonly string[] = Object.freeze([
  'id', 'owner_account', 'disabled', 'current', 'latest', 'lifetime', 'last_access', 'name', 'short_name',
  'theme_color', 'icon', 'subdomain', 'application', 'owner_label', 'icon_raster',
  'open_readers', 'open_writers',
]);

/**
 * Tables a statement may write. A single INSERT/REPLACE/UPDATE/DELETE names
 * exactly one target (the schema has no triggers or cascading foreign keys);
 * anything else, including DDL and multi-statement text, is treated as writing
 * every table.
 */
const WRITE_TARGET = /^\s*(?:INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+[A-Z]+)?|DELETE\s+FROM)\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?(?:[\s(]|$)/i;
const SELECT_ONLY = /^\s*SELECT\b/i;

function writeTarget(query: string): string | null {
  if (query.includes(';')) return null;
  return WRITE_TARGET.exec(query)?.[1]?.toLowerCase() ?? null;
}

function remember(cache: Map<string, unknown>, key: string, value: unknown): void {
  if (!cache.has(key) && cache.size >= MAX_CACHED_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

function norm(v: unknown): Bindable {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string" || v instanceof ArrayBuffer) return v;
  return JSON.stringify(v);
}

/**
 * Declared dependencies of a cached read: table names, plus `meta:<prefix>`
 * for metadata keys starting with `<prefix>`. A read without declared
 * dependencies is discarded by any write.
 */
export type CacheDeps = readonly string[];

interface CachedRead { value: unknown; deps: CacheDeps | null }

export class Db {
  // Security fences observe metadata transitions independently of read-cache eviction.
  // Only fixed, internal keys are registered, never arbitrary request identifiers.
  private metadataFences = new Map<string, {raw: string | null; token: object}>();

  /** A→B→A invalidates a read; unrelated writes, cache eviction and persistence do not. */
  fenceMeta(key: string): () => boolean {
    this.refreshMetadataFences(key);
    let observed = this.metadataFences.get(key);
    if (!observed) {
      observed = {raw: this.rawMeta(key), token: {}};
      this.metadataFences.set(key, observed);
    }
    const watched = observed, token = observed.token;
    return () => {this.refreshMetadataFences(key); return watched.token === token;};
  }

  private rawMeta(key: string): string | null {
    const cursor = this.sql.exec<{v:string}>('SELECT v FROM meta WHERE k=?',key);
    const value = cursor.toArray()[0]?.v ?? null;
    this.rowsRead += cursor.rowsRead || 0;
    return value;
  }

  private refreshMetadataFences(key?: string): void {
    for (const [name, observed] of this.metadataFences) {
      if (key !== undefined && key !== name) continue;
      try {
        const raw = this.rawMeta(name);
        if (raw !== observed.raw) {observed.raw = raw; observed.token = {};}
      } catch {
        // Missing or unreadable metadata cannot preserve an authorization fence.
        observed.token = {};
      }
    }
  }

  private cache = new Map<string, unknown>();
  private reads = new Map<string, CachedRead>();
  /** SQLite rows read through this handle since construction (the platform's metered unit). */
  rowsRead = 0;
  rowsWritten = 0;
  // Write generations: per table, bumped by every statement that wrote rows to it; `epoch` by any
  // write of unknown target, a rollback or a cache clear. See `generation`.
  private generations = new Map<string, number>();
  private epoch = 0;

  /**
   * An opaque token that changes whenever `table` may have changed: after a statement wrote rows
   * to it, a write of unknown target, a rollback or a cache clear. A value derived from the table
   * and tagged with the token stays exact while the token is unchanged; a synchronous writer that
   * knows its own deltas can advance such a value across its writes (`table-memo.ts`).
   */
  generation(table: string): string { return `${this.epoch}:${this.generations.get(table.toLowerCase()) ?? 0}`; }

  private bumpGeneration(query: string): void {
    const table = writeTarget(query);
    if (table === null) this.epoch++;
    else this.generations.set(table, (this.generations.get(table) ?? 0) + 1);
  }
  private readonly sql: SqlStorage;

  constructor(private readonly storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>, private readonly metadataChanged?: (key: string, changed: boolean) => void) {
    this.sql = storage.sql;
  }

  /**
   * Create the page's schema, or bring existing storage up to this release: all of it in one
   * transaction, so an upgrade that fails leaves the storage at the revision it had.
   */
  init(migrations: readonly StorageMigration[] = STORAGE_MIGRATIONS): void {
    const current = latestRevision(migrations);
    this.storage.transactionSync(() => {
      // SQLite and the storage implementation own their reserved internal objects.
      // Every application schema must identify itself before any initialization.
      const objects = this.all<{ name: string; type: string }>(
        "SELECT name,type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
      );
      const identity = objects.find(object => object.name === 'storage_schema');
      if (!identity) {
        if (objects.length) throw new StorageSchemaError('it holds tables but no schema identity');
        this.run(SCHEMA);
        this.ensureStoredFilesQuotaExempt();
        this.run('CREATE TABLE storage_schema (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL)');
        this.run('INSERT INTO storage_schema(id,revision) VALUES(1,?)', BASELINE_REVISION);
        this.migrate(BASELINE_REVISION, migrations);
        return;
      }

      if (identity.type !== 'table') throw new StorageSchemaError('the schema identity is not a table');
      let rows: { id: number; revision: number; readable_from?: number | null }[];
      try {
        rows = this.all('SELECT * FROM storage_schema');
        if (rows.some(row => !Number.isSafeInteger(row.id) || !Number.isSafeInteger(row.revision))) throw new Error('malformed');
      } catch { throw new StorageSchemaError('the schema identity is malformed'); }
      const first = rows[0];
      if (rows.length !== 1 || !first || first.id !== 1) throw new StorageSchemaError('the schema identity is not one row');
      const { revision: stored, readable_from: readableFrom } = first;
      if (stored < BASELINE_REVISION)
        throw new StorageSchemaError(`it is at revision ${stored}, and this release upgrades revision ${BASELINE_REVISION} and later`);
      if (stored > current && !(readableFrom && readableFrom <= current))
        throw new StorageSchemaError(`a newer release moved it to revision ${stored}, and this one supports ${current}; deploy a release that supports revision ${readableFrom ?? stored} or later`);

      const tables = new Set(objects.filter(object => object.type === 'table').map(object => object.name));
      const missing = tablesAfter(SCHEMA, migrations.filter(step => step.revision <= stored)).filter(table => !tables.has(table));
      if (missing.length) throw new StorageSchemaError(`revision ${stored} is missing required tables (${missing.join(', ')})`);
      this.ensureStoredFilesQuotaExempt();
      this.migrate(stored, migrations);
    });
    this.preloadMeta();
  }

  /** Take every step after `stored`, and record the revision and the oldest release that can still use it. */
  private migrate(stored: number, migrations: readonly StorageMigration[]): void {
    const steps = migrations.filter(step => step.revision > stored);
    if (!steps.length) return;
    for (const step of steps) {
      if (step.sql.trim()) this.run(step.sql);
      step.backfill?.(this);
    }
    if (!this.all<{ name: string }>('PRAGMA table_info(storage_schema)').some(column => column.name === 'readable_from'))
      this.run('ALTER TABLE storage_schema ADD COLUMN readable_from INTEGER');
    this.run('UPDATE storage_schema SET revision=?, readable_from=? WHERE id=1',
      steps.at(-1)!.revision, Math.max(...migrations.map(step => step.readableFrom)));
  }

  private ensureStoredFilesQuotaExempt(): void {
    const storedCols = this.all<{ name: string }>('PRAGMA table_info(stored_files)');
    if (!storedCols.some(col => col.name === 'quota_exempt')) {
      this.run('ALTER TABLE stored_files ADD COLUMN quota_exempt INTEGER NOT NULL DEFAULT 0');
    }
  }

  /** Load the hot metadata keys in one statement. */
  preloadMeta(keys: readonly string[] = PRELOADED_META_KEYS): void {
    const rows = this.execute<{ k: string; v: string }>(`SELECT k,v FROM meta WHERE k IN (${keys.map(() => '?').join(',')})`, [...keys]);
    const found = new Map(rows.map(row => [row.k, row.v]));
    for (const k of keys) {
      const raw = found.get(k);
      remember(this.cache, k, raw === undefined ? MISSING : JSON.parse(raw));
    }
  }

  all<T = Record<string, unknown>>(query: string, ...args: unknown[]): T[] {
    // Only a single SELECT is known to be read-only. This also invalidates for
    // DDL and writes with RETURNING, including statements that write zero rows.
    if (!SELECT_ONLY.test(query) || query.includes(';')) this.invalidateWrite(query);
    return this.execute<T>(query, args);
  }

  private execute<T>(query: string, args: unknown[]): T[] {
    try {
      const cursor = this.sql.exec(query, ...args.map(norm));
      try { return cursor.toArray() as T[]; }
      finally {
        this.rowsRead += cursor.rowsRead || 0;
        this.rowsWritten += cursor.rowsWritten || 0;
        if (cursor.rowsWritten) { this.bumpGeneration(query); this.invalidateWrite(query); }
      }
    } catch (error) {
      this.clearCache();
      throw error;
    }
  }

  /** Discard what a write statement may have changed. */
  private invalidateWrite(query: string): void {
    const table = SELECT_ONLY.test(query) && !query.includes(';') ? null : writeTarget(query);
    if (table === null) { this.clearCache(); return; }
    if (table === 'meta') {
      this.refreshMetadataFences();
      // A raw metadata statement may touch any key.
      this.cache.clear();
      this.dropReads(deps => deps.some(dep => dep === 'meta' || dep.startsWith('meta:')));
      return;
    }
    this.dropReads(deps => deps.includes(table));
  }

  private invalidateMetaKey(k: string): void {
    this.dropReads(deps => deps.some(dep => dep === 'meta' || dep.startsWith('meta:') && k.startsWith(dep.slice(5))));
  }

  private dropReads(affected: (deps: CacheDeps) => boolean): void {
    for (const [key, read] of this.reads) if (read.deps === null || affected(read.deps)) this.reads.delete(key);
  }

  one<T = Record<string, unknown>>(query: string, ...args: unknown[]): T | null {
    return (this.all<T>(query, ...args)[0] ?? null) as T | null;
  }

  run(query: string, ...args: unknown[]): void {
    this.all(query, ...args);
  }

  /**
   * Instance-local reads; rollback and eviction discard them. Writes discard
   * the reads that declare an affected dependency, or every read without
   * declared dependencies.
   */
  cached<T>(key: string, read: () => T, deps?: CacheDeps): T {
    const hit = this.reads.get(key);
    if (hit) return hit.value as T;
    const value = read();
    if (!this.reads.has(key) && this.reads.size >= MAX_CACHED_ENTRIES) this.reads.delete(this.reads.keys().next().value!);
    this.reads.set(key, { value, deps: deps ? deps.map(dep => dep.startsWith('meta:') ? dep : dep.toLowerCase()) : null });
    return value;
  }

  cachedAsync<T>(key: string, read: () => Promise<T>, deps?: CacheDeps): Promise<T> {
    return this.cached(key, () => {
      const value = read().catch(error => {
        if (this.reads.get(key)?.value === value) this.reads.delete(key);
        throw error;
      });
      return value;
    }, deps);
  }

  /** Discard one cached read, e.g. after a dependency changed outside SQL. */
  forget(key: string): void { this.reads.delete(key); }

  /** Replace one cached read with a value already derived from the committed dependencies. */
  remember<T>(key: string, value: T, deps?: CacheDeps): void {
    this.reads.delete(key);
    this.cached(key, () => value, deps);
  }

  /** The cached read for `key`, without computing it. */
  peek<T>(key: string): T | undefined { return this.reads.get(key)?.value as T | undefined; }

  get<T>(k: string, def: T): T {
    if (this.cache.has(k)) {
      const value = this.cache.get(k);
      return value === MISSING ? def : value as T;
    }
    const row = this.execute<{ v: string }>("SELECT v FROM meta WHERE k = ?", [k])[0];
    const v = row ? (JSON.parse(row.v) as T) : def;
    // Publication reads may probe arbitrary missing identities. Bound metadata
    // misses as well as present values so read-only requests cannot grow memory.
    remember(this.cache, k, row ? v : MISSING);
    return v;
  }

  set(k: string, v: unknown): void {
    if (v === undefined || v === null) {
      this.del(k);
      return;
    }
    // Retried control operations often repeat the same metadata. Compare in SQL
    // so mutable caller objects and cold caches cannot hide a real change.
    const cursor = this.execMeta("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE meta.v <> excluded.v", k, JSON.stringify(v));
    remember(this.cache, k, v);
    if (cursor) this.invalidateMetaKey(k);
    this.metadataChanged?.(k, cursor);
  }

  del(k: string): void {
    const written = this.execMeta("DELETE FROM meta WHERE k = ?", k);
    remember(this.cache, k, MISSING);
    if (written) this.invalidateMetaKey(k);
    this.metadataChanged?.(k, written);
  }

  /** One-key metadata write; returns whether a row changed. */
  private execMeta(query: string, ...args: Bindable[]): boolean {
    try {
      const cursor = this.sql.exec(query, ...args);
      cursor.toArray();
      this.rowsRead += cursor.rowsRead || 0;
      this.rowsWritten += cursor.rowsWritten || 0;
      if (cursor.rowsWritten) this.refreshMetadataFences(String(args[0]));
      return cursor.rowsWritten > 0;
    } catch (error) {
      this.clearCache();
      throw error;
    }
  }

  clearCache(): void {
    this.epoch++;
    this.refreshMetadataFences();
    this.cache.clear();
    this.reads.clear();
  }

  /** Run a synchronous SQLite batch atomically; rolls back and clears caches on throw. */
  transaction<T>(write: () => T): T {
    try {
      return this.storage.transactionSync(write);
    } catch (error) {
      this.clearCache();
      throw error;
    }
  }
}
