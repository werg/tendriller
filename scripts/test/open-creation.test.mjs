import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { openCreation, openCreationSql } from '../open-creation.mjs';

// A fresh accounts database, as `wrangler d1 migrations apply` makes it, and `query` answering as `wrangler d1 execute --json` does
function accounts() {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../../server/migrations/', import.meta.url);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(file, dir), 'utf8'));
  const query = async sql => {
    db.exec('BEGIN');
    try {
      const answer = sql.split(/;\n|;$/).map(s => s.trim()).filter(Boolean).map(statement => {
        const prepared = db.prepare(statement);
        if (/^\s*select/i.test(statement)) return { results: prepared.all(), meta: { changes: 0 } };
        return { results: [], meta: { changes: Number(prepared.run().changes) } };
      });
      db.exec('COMMIT');
      return answer;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return { db, query, mode: () => db.prepare('SELECT mode FROM service_state WHERE id=1').get().mode };
}

const quiet = { log: () => {}, sleep: async () => {} };

test('a fresh accounts database starts paused; the deploy opens it once, with an audit row, and readiness must agree', async () => {
  const { db, query, mode } = accounts();
  assert.equal(mode(), 'creation_paused', 'migrations leave creation paused');
  const opened = await openCreation({ query, readMode: async () => mode(), now: 1, id: '00000000-0000-4000-8000-000000000001', ...quiet });
  assert.deepEqual(opened, { opened: true, mode: 'open', reason: 'fresh database' });
  assert.equal(mode(), 'open');
  assert.deepEqual({ ...db.prepare("SELECT actor, action, subject FROM audit_log WHERE subject='service'").get() }, { actor: 'deploy', action: 'open', subject: 'service' });
  // The next deploy finds it open and changes nothing
  assert.deepEqual(await openCreation({ query, readMode: async () => mode(), ...quiet }), { opened: false, mode: 'open', reason: 'already open' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE subject='service'").get().n, 1);
  // Readiness that never says open fails the step
  const again = accounts();
  await assert.rejects(openCreation({ query: again.query, readMode: async () => 'creation_paused', readinessPolls: 2, ...quiet }), /readiness still reports creation_paused/);
});

test('a deploy never undoes a pause made after the database was opened, never opens a used database, and leaves read-only alone', async () => {
  // Paused by the budget webhook after the deploy opened it (server/src/budget.ts writes the audit row)
  const paused = accounts();
  await openCreation({ query: paused.query, readMode: async () => paused.mode(), ...quiet });
  paused.db.exec("UPDATE service_state SET mode='creation_paused' WHERE id=1");
  paused.db.exec("INSERT INTO audit_log (id, actor, action, subject, reason, created_at) VALUES ('b', 'cloudflare', 'creation_paused', 'service', 'budget', 2)");
  const kept = await openCreation({ query: paused.query, readMode: async () => paused.mode(), ...quiet });
  assert.equal(kept.opened, false);
  assert.match(kept.reason, /not fresh \(0 accounts, 2 recorded service-mode changes\)/);
  assert.equal(paused.mode(), 'creation_paused');
  // A database that holds accounts (opened by an operator's SQL, then paused, with no audit row) stays paused
  const used = accounts();
  used.db.exec("INSERT INTO accounts (id, created_at, email) VALUES ('acct', 1, 'a@example.invalid')");
  assert.equal((await openCreation({ query: used.query, readMode: async () => used.mode(), ...quiet })).opened, false);
  assert.equal(used.mode(), 'creation_paused');
  assert.equal(used.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, 0, 'nothing is recorded when nothing opens');
  // Read-only stays read-only
  const stopped = accounts();
  stopped.db.exec("UPDATE service_state SET mode='read_only' WHERE id=1");
  const logged = [];
  assert.equal((await openCreation({ query: stopped.query, readMode: async () => stopped.mode(), log: line => logged.push(line), sleep: async () => {} })).mode, 'read_only');
  assert.equal(stopped.mode(), 'read_only');
  assert.match(logged[0], /^::warning::the service is read-only/);
});

test('the open is one conditional batch with a well-formed audit id', () => {
  assert.throws(() => openCreationSql({ now: 1, id: "x'; DROP TABLE accounts; --" }), /UUID/);
  const sql = openCreationSql({ now: 5, id: '00000000-0000-4000-8000-000000000005' });
  assert.equal(sql.split(';\n').length, 2);
  assert.match(sql, /UPDATE service_state SET mode='open' WHERE id=1 AND mode='creation_paused'/);
});
