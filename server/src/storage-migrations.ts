// How a page's database moves from one storage revision to the next, on every deployment. An
// upgrade keeps the page's data: opening a page brings its database up to this release in one
// transaction, or leaves it exactly as it was.
//
// `SCHEMA` in db.ts is the baseline and never changes. A schema change is a new step at the end of
// `STORAGE_MIGRATIONS` with the next revision (docs/OPERATIONS.md, storage upgrades). A fresh page
// takes the same steps as an old one, so both have the same schema.
import type { Db } from './db';

/** The revision of `SCHEMA`: the oldest storage this release opens. */
export const BASELINE_REVISION = 23;

export interface StorageMigration {
  /** One more than the step before it; the first follows `BASELINE_REVISION`. */
  readonly revision: number;
  /** What changes, in a few words. */
  readonly summary: string;
  /**
   * The oldest revision whose release still works on storage that took this step, so a deploy can
   * be rolled back and two versions can run side by side during a rollout. An additive step (a new
   * table, or a column whose default is right for the rows an older release writes) names an
   * earlier revision. A step that removes or reinterprets something names its own.
   */
  readonly readableFrom: number;
  /** Schema changes: every CREATE, ALTER and DROP belongs here, not in `backfill`. */
  readonly sql: string;
  /** Moves rows, after `sql`, in the same transaction. Keep it bounded: it runs while the page opens. */
  readonly backfill?: (db: Pick<Db, 'all' | 'one' | 'run'>) => void;
}

/** Append only: a step that any deployment has run is never edited, reordered or removed. */
export const STORAGE_MIGRATIONS: readonly StorageMigration[] = Object.freeze([
  {
    revision: 24,
    summary: 'MCP Events subscriptions (mcp-events.ts)',
    readableFrom: 23,
    sql: `CREATE TABLE mcp_event_subscriptions(
      id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, account_id TEXT NOT NULL, client_id TEXT NOT NULL, final INTEGER NOT NULL,
      url TEXT NOT NULL, secret TEXT NOT NULL, previous_secret TEXT, rotate_until INTEGER, expires_at INTEGER NOT NULL,
      event_id TEXT, message_id TEXT, event_kind TEXT, event_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER,
      window_at INTEGER NOT NULL DEFAULT 0, window_count INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX mcp_event_subscriptions_due ON mcp_event_subscriptions(due);`,
  },
  {
    revision: 25,
    summary: 'Find a release file\'s references by its hash',
    readableFrom: 23,
    sql: 'CREATE INDEX version_files_hash ON version_files(hash);',
  },
  {
    revision: 26,
    summary: 'The browser of each page sign-in and of the devices attested through it (device-browsers.ts)',
    readableFrom: 23,
    sql: `ALTER TABLE page_sessions ADD COLUMN browser TEXT;
    CREATE TABLE device_browsers(device TEXT PRIMARY KEY, account_id TEXT NOT NULL, browser TEXT NOT NULL, noted_at INTEGER NOT NULL) WITHOUT ROWID;`,
  },
]);

const IDENTIFIER = '["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?';
const TABLE_CHANGE = new RegExp([
  `CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENTIFIER}`,
  `DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${IDENTIFIER}`,
  `ALTER\\s+TABLE\\s+${IDENTIFIER}\\s+RENAME\\s+TO\\s+${IDENTIFIER}`,
].join('|'), 'gi');

/** The tables a database holds after the baseline and these steps. */
export function tablesAfter(baseline: string, migrations: readonly StorageMigration[]): string[] {
  const tables = new Set<string>();
  for (const sql of [baseline, ...migrations.map(step => step.sql)])
    for (const [, created, dropped, from, to] of sql.replace(/--[^\n]*/g, '').matchAll(TABLE_CHANGE)) {
      if (created) tables.add(created);
      if (dropped) tables.delete(dropped);
      if (from) { tables.delete(from); tables.add(to!); }
    }
  return [...tables];
}

/** The revision these steps lead to. Throws when they are not one unbroken sequence. */
export function latestRevision(migrations: readonly StorageMigration[]): number {
  let revision = BASELINE_REVISION;
  for (const step of migrations) {
    if (step.revision !== revision + 1) throw new Error(`Storage migration ${step.revision} does not follow revision ${revision}`);
    if (step.readableFrom < BASELINE_REVISION || step.readableFrom > step.revision)
      throw new Error(`Storage migration ${step.revision} cannot be readable from revision ${step.readableFrom}`);
    revision = step.revision;
  }
  return revision;
}
