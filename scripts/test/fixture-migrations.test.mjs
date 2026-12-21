// A fixture host applies its engine's account migrations as one batch, in order
// (scripts/first-app-fixture.mjs applyMigrations): 0.5 s instead of 4-5 s statement by statement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMigrations, migrationStatements } from '../first-app-fixture.mjs';

test('the engine migrations go to the accounts database as one ordered batch', async t => {
  const engine = await mkdtemp(join(tmpdir(), 'fixture-migrations-'));
  t.after(() => rm(engine, { recursive: true, force: true }));
  const dir = join(engine, 'package/migrations');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '0002_second.sql'), 'CREATE TABLE c (z INTEGER);\n');
  await writeFile(join(dir, '0001_first.sql'), `PRAGMA foreign_keys = ON;
CREATE TABLE a (x INTEGER);
CREATE TRIGGER a_guard BEFORE INSERT ON a
BEGIN
  SELECT RAISE(ABORT, 'no');
END;
`);
  await writeFile(join(dir, 'README.md'), 'not a migration');
  await writeFile(join(dir, '0003_Not-A-Migration.sql'), 'DROP TABLE a;');
  const statements = await migrationStatements(engine);
  assert.equal(statements.length, 4);
  assert.match(statements[0], /^PRAGMA foreign_keys/u);
  assert.match(statements[2], /^CREATE TRIGGER a_guard[\s\S]*END$/u, 'a trigger body stays one statement');
  assert.match(statements[3], /^CREATE TABLE c/u);

  const calls = [];
  const accounts = {
    prepare: query => ({ query, run: async () => { calls.push(['run', query]); } }),
    batch: async prepared => { calls.push(['batch', prepared.map(p => p.query)]); },
  };
  assert.equal(await applyMigrations(accounts, engine), 4);
  assert.deepEqual(calls, [['batch', statements]], 'one batch holding every statement in order, none run alone');

  await rm(dir, { recursive: true });
  await mkdir(dir);
  await assert.rejects(applyMigrations(accounts, engine), /no migrations/u);
});
