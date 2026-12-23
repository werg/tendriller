// The production gate for storage: this checkout upgrades what production holds and keeps every row.
//
// scripts/compat/production.json names the commit production runs. The page database is created by
// that commit's own server/src/db.ts, filled, and opened by this checkout's; the accounts database
// is built from that commit's migrations, filled, and brought up to date with this checkout's.
// A migration that a deployment has applied is never edited, renamed or removed.
//
// CI checks the production commit out at `.compat/production`; elsewhere it is read from git history.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from '../lib/esbuild.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const root = resolve(import.meta.dirname, '../..'), productionDir = join(root, '.compat/production');
const { deployed } = JSON.parse(readFileSync(join(root, 'scripts/compat/production.json'), 'utf8'));
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const checkedOut = existsSync(join(productionDir, 'server/src/db.ts'));
/** The files of the production commit under `paths`, by path. */
function productionFiles(...paths) {
  const files = checkedOut
    ? paths.flatMap(path => readdirSync(join(productionDir, path)).map(name => `${path}/${name}`))
    : git('ls-tree', '--name-only', deployed.tendriller, ...paths.map(path => `${path}/`)).trim().split('\n');
  return new Map(files.map(file => [file, () => checkedOut ? readFileSync(join(productionDir, file), 'utf8') : git('show', `${deployed.tendriller}:${file}`)]));
}
const quoted = name => `"${name.replaceAll('"', '""')}"`;
const tablesOf = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all().map(row => String(row.name));
const rowsOf = (db, table) => db.prepare(`SELECT * FROM ${quoted(table)}`).all().map(row => ({ ...row }));

/** A value for one column that satisfies the table's own checks. */
function sample(table, sql, { name, type }, row) {
  const check = pattern => new RegExp(pattern.replace('NAME', name), 'iu').exec(sql)?.[1];
  const special = { 'premium_grants.expires_at': row + 10, 'service_usage_daily.day': `2026-01-0${row}`, 'service_inventory_daily.day': `2026-01-0${row}`,
    'cloud_agent_requests.result': row === 1 ? null : '{}', 'cloud_agent_requests.status': row === 1 ? 'pending' : 'completed' }[`${table}.${name}`];
  if (special !== undefined) return special;
  if (/INT|REAL|NUM/iu.test(type)) return check('\\bNAME IN \\((0), 1\\)') ? row - 1 : row;
  if (/BLOB/iu.test(type)) return new Uint8Array([row, 2, 3]);
  const length = check('length\\(NAME\\) = (\\d+)'), prefix = check("\\bNAME GLOB '([a-z]+_)\\*'");
  return check("\\bNAME\\s+(?:IN \\(|= )'([^']+)'") ?? (length ? String(row).repeat(Number(length)) : `${prefix ?? ''}${name}-${row}`);
}
/** Two rows in every table (one where the schema allows only one), with a value in every column. Triggers and references are off while filling. */
function fill(db) {
  const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all();
  db.exec('PRAGMA foreign_keys=OFF');
  for (const { name } of triggers) db.exec(`DROP TRIGGER ${quoted(name)}`);
  for (const { name: table, sql } of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()) {
    if (rowsOf(db, table).length) continue;
    const columns = db.prepare(`PRAGMA table_info(${quoted(table)})`).all();
    for (const row of /\bid = 1\b/u.test(sql) ? [1] : [1, 2])
      try {
        db.prepare(`INSERT INTO ${quoted(table)}(${columns.map(column => quoted(column.name)).join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
          .run(...columns.map(column => sample(table, sql, column, row)));
      } catch (cause) { throw new Error(`sample() makes no valid row for ${table}`, { cause }); }
  }
  for (const { sql } of triggers) db.exec(sql);
  return new Map(tablesOf(db).map(table => [table, rowsOf(db, table)]));
}
/** Every row is still there, with the value it had in every column that still exists. */
function assertKept(db, before, dropped = new Set()) {
  const now = new Set(tablesOf(db));
  for (const [table, rows] of before) {
    if (!now.has(table)) { assert.ok(dropped.has(table), `the upgrade lost the table ${table}`); continue; }
    const columns = new Set(db.prepare(`PRAGMA table_info(${quoted(table)})`).all().map(column => String(column.name)));
    const lost = Object.keys(rows[0] ?? {}).filter(column => !columns.has(column) && !dropped.has(`${table}.${column}`));
    assert.deepEqual(lost, [], `the upgrade lost columns of ${table}`);
    const kept = row => Object.fromEntries(Object.entries(row).filter(([column]) => columns.has(column)));
    const after = rowsOf(db, table);
    assert.deepEqual(after.map(row => Object.fromEntries(Object.keys(kept(rows[0] ?? {})).map(column => [column, row[column]]))), rows.map(kept), `the upgrade changed rows of ${table}`);
  }
}

test('this checkout opens a page database production created, and keeps every row', async t => {
  const work = tempDir(t, 'storage-upgrade-');
  const load = async (name, entry) => {
    const compiled = await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
    writeFileSync(join(work, `${name}.mjs`), compiled.outputFiles[0].text);
    return import(pathToFileURL(join(work, `${name}.mjs`)).href);
  };
  for (const [file, read] of productionFiles('server/src')) {
    if (!/\/(?:db|storage-migrations)\.ts$/u.test(file)) continue;
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), read());
  }
  const production = await load('production', join(work, 'server/src/db.ts')), current = await load('current', join(root, 'server/src/db.ts'));

  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  /** The part of a Durable Object's storage that the page database uses. */
  const storage = {
    sql: { exec(query, ...values) {
      if (!values.length && query.replace(/;\s*$/u, '').includes(';')) { sqlite.exec(query); return { toArray: () => [], rowsRead: 0, rowsWritten: 0 }; }
      const rows = sqlite.prepare(query).all(...values.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value));
      return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
    } },
    transactionSync(write) {
      sqlite.exec('BEGIN');
      try { const result = write(); sqlite.exec('COMMIT'); return result; }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
  new production.Db(storage).init();
  sqlite.exec("INSERT INTO meta VALUES('name','\"Kept\"')");
  const before = fill(sqlite);
  assert.ok(before.size >= 10 && [...before.values()].every(rows => rows.length), 'every table holds something to lose');
  new current.Db(storage).init();
  assert.equal(sqlite.prepare('SELECT revision FROM storage_schema').get().revision, current.STORAGE_SCHEMA_REVISION);
  before.delete('storage_schema');
  assertKept(sqlite, before);
  assert.equal(new current.Db(storage).get('name', null), 'Kept');
});

/** Tables and columns a later migration may drop: each is unread by the release named here, which must be deployed first. */
const RECORD = JSON.parse(readFileSync(join(root, 'scripts/compat/account-migrations.json'), 'utf8'));
const migrations = readdirSync(join(root, 'server/migrations')).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name)).sort();
const migration = name => readFileSync(join(root, 'server/migrations', name), 'utf8');

/** What a database holds, however its files wrote it: columns, constraints, references, indexes, views and triggers. */
function schemaOf(db) {
  const text = sql => sql.replace(/--[^\n]*/gu, '').replace(/IF NOT EXISTS /giu, '').replaceAll('"', '').replace(/\s+/gu, ' ').replace(/\s*([(),;=<>])\s*/gu, '$1').trim();
  /** A table's definitions, split at the commas outside parentheses: an added column stands after the constraints. */
  const definitions = sql => {
    const parts = ['']; let depth = 0;
    for (const char of sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'))) {
      if (char === '(') depth++; else if (char === ')') depth--;
      if (char === ',' && depth === 0) parts.push(''); else parts[parts.length - 1] += char;
    }
    return [...parts.sort(), sql.slice(sql.lastIndexOf(')'))];
  };
  return Object.fromEntries(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY type,name").all()
    .map(({ type, name, sql }) => [`${type} ${name}`, type === 'table' ? definitions(text(sql)) : text(sql)]));
}

test('the accounts database takes this checkout\'s migrations on top of production\'s, keeps every row and equals a new one', t => {
  const applied = [...productionFiles('server/migrations')].filter(([file]) => file.endsWith('.sql')).map(([file, read]) => [file.split('/').at(-1), read()]).sort(([a], [b]) => a < b ? -1 : 1);
  assert.ok(applied.length, 'production\'s migrations are readable');
  const pending = migrations.filter(name => !applied.some(([known]) => known === name));
  for (const name of pending) assert.ok(name > applied.at(-1)[0], `${name} sorts before ${applied.at(-1)[0]}, which production already applied`);
  const db = new DatabaseSync(':memory:'), fresh = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fresh.close(); });
  for (const [, sql] of applied) db.exec(sql);
  const before = fill(db);
  for (const name of pending) db.exec(migration(name));
  assertKept(db, before, new Set(Object.keys(RECORD.dropped)));
  for (const name of migrations) fresh.exec(migration(name));
  assert.deepEqual(schemaOf(db), schemaOf(fresh));
});

test('account migrations are append-only, and one that takes something away says which release stopped using it', () => {
  const digest = name => createHash('sha256').update(migration(name)).digest('hex');
  const recorded = Object.keys(RECORD.sha256);
  assert.deepEqual(recorded.filter(name => !migrations.includes(name)), [], 'a recorded migration was removed or renamed');
  for (const name of recorded) assert.equal(digest(name), RECORD.sha256[name], `${name} was edited; add a new migration instead`);
  assert.deepEqual(migrations.filter(name => !recorded.includes(name)).map(name => `"${name}": "${digest(name)}"`), [], 'record new migrations in scripts/compat/account-migrations.json');
  assert.deepEqual(recorded, [...recorded].sort());
  const numbers = migrations.map(name => Number(name.slice(0, 4)));
  assert.equal(new Set(numbers).size, numbers.length, 'every migration has a number of its own');
  assert.deepEqual(migrations.filter((name, i) => i > 0 && numbers[i] <= RECORD.taken), [], `deployments have recorded numbers up to ${RECORD.taken}: go on after them`);
  assert.equal(migrations[0], '0001_accounts.sql', 'deployments have recorded the first migration under this name');
  for (const [name, why] of Object.entries(RECORD.dropped)) assert.ok(typeof why === 'string' && why.length > 20, `${name} says why it may go`);
});
