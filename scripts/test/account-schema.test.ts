import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';

// Every account migration in order, as deploys apply them (`wrangler d1 migrations apply`).
const MIGRATIONS = readdirSync(new URL('../../server/migrations/', import.meta.url))
  .filter((name): boolean => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
  .sort();

type SqlRow = Record<string, unknown>;

function queryOne(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): SqlRow | undefined {
  return db.prepare(sql).get(...params) as SqlRow | undefined;
}

function applyMigrations(db: DatabaseSync): void {
  for (const file of MIGRATIONS) {
    db.exec(readFileSync(new URL('../../server/migrations/' + file, import.meta.url), 'utf8'));
  }
}

test('the fresh account baseline enforces reservations and account limits atomically', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  applyMigrations(db);
  assert.deepEqual({ ...queryOne(db, 'SELECT mode,reserved FROM service_state') }, { mode: 'creation_paused', reserved: 0 });
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('owner',1,'owner@example.test')");
  db.exec("INSERT INTO tendrils(id,owner_account,created_at) VALUES('page','owner',1)");
  db.exec("UPDATE tendrils SET reserved=1024 WHERE id='page'");
  assert.equal(queryOne(db, "SELECT reserved FROM accounts WHERE id='owner'")?.reserved, 1024);
  assert.equal(queryOne(db, 'SELECT reserved FROM service_state')?.reserved, 1024);
  assert.throws(() => db.exec("UPDATE tendrils SET reserved=2147483649 WHERE id='page'"), /account_full/);
  assert.equal(queryOne(db, "SELECT reserved FROM tendrils WHERE id='page'")?.reserved, 1024);
  assert.equal(queryOne(db, 'SELECT reserved FROM service_state')?.reserved, 1024);
  db.exec("UPDATE accounts SET suspended_at=100 WHERE id='owner'");
  assert.equal(queryOne(db, "SELECT action FROM suspension_queue WHERE tendril_id='page'")?.action, 'disable');
  db.exec("DELETE FROM tendrils WHERE id='page'");
  assert.equal(queryOne(db, "SELECT reserved FROM accounts WHERE id='owner'")?.reserved, 0);
  assert.equal(queryOne(db, 'SELECT reserved FROM service_state')?.reserved, 0);
});

test('agent handles, keys and grants are constrained, and agent rows cascade with their account and page', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db);
  for (const table of [
    'integration_oauth_access', 'integration_oauth_codes', 'integration_oauth_refresh',
    'integration_oauth_grants', 'integration_oauth_intents', 'integration_oauth_clients', 'mcp_connections', 'mcp_page_removals', 'agents', 'agent_grants', 'agent_join_codes', 'agent_access_requests', 'agent_actions',
    'system_broadcasts', 'broadcast_keys', 'agent_versions', 'page_versions',
    'subscriptions', 'billing_events', 'usage_periods',
    'premium_grants', 'service_usage_daily', 'service_inventory_daily',
    'oauth_custom_providers', 'outbound_oauth_states', 'outbound_connections', 'outbound_page_grants', 'identity_groups', 'page_group_rules', 'page_org_members',
  ]) {
    assert.equal(queryOne(db, 'SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', table)?.name, table);
  }
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('owner',1,'owner@example.test')");
  db.exec("INSERT INTO tendrils(id,owner_account,created_at) VALUES('aaaaaaaaaaaa','owner',1)");
  const signingKey = 'cd'.repeat(1952);
  const wrapKey = 'ab'.repeat(1184);
  db.prepare("INSERT INTO agents(id,account_id,handle,bio,token_hash,public_key,wrap_key,created_at) VALUES('ag_one','owner','maintainer','Keeps notes','hash-1',?,?,1)").run(signingKey, wrapKey);
  assert.throws(() => db.prepare("INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,created_at) VALUES('ag_two','owner','Maintainer','hash-2',?,?,1)").run(signingKey, wrapKey), /UNIQUE/);
  assert.throws(() => db.prepare("INSERT INTO agents(id,handle,token_hash,public_key,wrap_key,created_at) VALUES('ag_three','orphan','hash-3',?,?,1)").run(signingKey, wrapKey), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,created_at) VALUES('ag_short','owner','short-wrap','hash-4',?,?,1)").run(signingKey, 'ab'.repeat(32)), /invalid agents\.wrap_key length/);
  db.exec("INSERT INTO agent_grants(agent_id,page_id,scopes,granted_at,granted_by) VALUES('ag_one','aaaaaaaaaaaa','[]',1,'creator')");
  db.exec("INSERT INTO agent_join_codes(code_hash,account_id,scopes,expires_at,page_id,sponsored) VALUES('page-code','owner','[]',2,'aaaaaaaaaaaa',0)");
  assert.equal(queryOne(db, "SELECT COUNT(*) AS n FROM agent_join_codes WHERE page_id='aaaaaaaaaaaa'")?.n, 1);
  db.exec("DELETE FROM tendrils WHERE id='aaaaaaaaaaaa'");
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM agent_grants')?.n, 0);
  assert.equal(queryOne(db, "SELECT COUNT(*) AS n FROM agent_join_codes WHERE page_id='aaaaaaaaaaaa'")?.n, 0);
  db.exec("INSERT INTO agent_join_codes(code_hash,account_id,scopes,expires_at) VALUES('code','owner','[]',2)");
  db.exec("DELETE FROM accounts WHERE id='owner'");
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM agents')?.n, 0);
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM agent_join_codes')?.n, 0);
});

test("a month's usage keeps the billing terms the month ended with", (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of MIGRATIONS.filter(name => name < '0065')) db.exec(readFileSync(new URL('../../server/migrations/' + file, import.meta.url), 'utf8'));
  const month = queryOne(db, "SELECT strftime('%Y-%m', 'now') AS now")?.now as string;
  const use = (account: string, period: string) => db.prepare('INSERT INTO usage_periods(account_id,period,mcp_calls,updated_at) VALUES(?,?,1,1)').run(account, period);
  const terms = (account: string, period: string) => Object.values(queryOne(db, 'SELECT plan,payg_enabled,payg_spend_cap_cents,mcp_call_cap FROM usage_periods WHERE account_id=? AND period=?', account, period) ?? {});
  for (const id of ['old', 'new']) db.exec(`INSERT INTO accounts(id,created_at,email,plan,payg_enabled,payg_spend_cap_cents,mcp_call_cap) VALUES('${id}',1,'${id}@example.test','pro',1,900,7)`);
  use('old', '2020-01');
  use('old', month);
  db.exec(readFileSync(new URL('../../server/migrations/0065_usage_terms.sql', import.meta.url), 'utf8'));
  assert.deepEqual(terms('old', month), ['pro', 1, 900, 7], 'the running month is filled in');
  assert.deepEqual(terms('old', '2020-01'), [null, 0, null, null], 'nobody knows what an earlier month was billed by');
  use('new', '2020-01');
  use('new', month);
  db.exec("UPDATE accounts SET plan='team', payg_spend_cap_cents=NULL, mcp_call_cap=8 WHERE id='new'");
  assert.equal(queryOne(db, 'SELECT changes() AS n')?.n, 1, 'a batch that asks changes() sees only the account');
  assert.deepEqual(terms('new', month), ['team', 1, null, 8]);
  assert.deepEqual(terms('new', '2020-01'), ['pro', 1, 900, 7]);
  assert.match(String(queryOne(db, "EXPLAIN QUERY PLAN SELECT account_id FROM usage_periods WHERE period='2020-01' AND payg_enabled=1 AND account_id>'' ORDER BY account_id LIMIT 100")?.detail), /usage_periods_payg/);
});

test('configurable account limits default to production caps and allow unlimited NULL caps for localhost', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db);
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('owner',1,'owner@example.test')");
  // Default unified page & resident cap is 20.
  for (let i = 1; i <= 20; i++) {
    db.exec(`INSERT INTO tendrils(id,owner_account,created_at,lifetime) VALUES('p000000000${String(i).padStart(2, '0')}','owner',1,'resident')`);
  }
  assert.throws(() => db.exec("INSERT INTO tendrils(id,owner_account,created_at,lifetime) VALUES('p00000000021','owner',1,'resident')"), /account_tendrils_full/);
  // Per-account Pro override raises caps atomically without touching service_state.
  db.exec("UPDATE accounts SET plan='pro', page_cap=100, resident_cap=100, storage_cap=21474836480 WHERE id='owner'");
  for (let i = 21; i <= 23; i++) {
    db.exec(`INSERT INTO tendrils(id,owner_account,created_at,lifetime) VALUES('p000000000${String(i).padStart(2, '0')}','owner',1,'resident')`);
  }
  // Non-destructive downgrade: existing 23 pages remain intact, releasing bytes still works, new page inserts block.
  db.exec("UPDATE accounts SET plan='free', page_cap=20, resident_cap=20, storage_cap=1073741824 WHERE id='owner'");
  assert.throws(() => db.exec("INSERT INTO tendrils(id,owner_account,created_at,lifetime) VALUES('p00000000024','owner',1,'resident')"), /account_tendrils_full/);
  db.exec("UPDATE tendrils SET lifetime='ad_hoc' WHERE id='p00000000023'");
  // Custom domain & named subdomain rows cascade cleanly when a page is deleted.
  db.exec("INSERT INTO custom_domains(hostname,account_id,tendril_id,status,created_at,updated_at) VALUES('app.team.test','owner','p00000000001','active',1,1)");
  db.exec("INSERT INTO page_subdomains(subdomain,account_id,tendril_id,created_at,updated_at) VALUES('my-team-app','owner','p00000000001',1,1)");
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM custom_domains')?.n, 1);
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM page_subdomains')?.n, 1);
  // Setting NULL removes caps (localhost dev mode).
  db.exec('UPDATE service_state SET account_page_cap=NULL, account_resident_cap=NULL, account_storage_cap=NULL WHERE id=1');
  for (let i = 24; i <= 28; i++) {
    db.exec(`INSERT INTO tendrils(id,owner_account,created_at,lifetime) VALUES('p000000000${String(i).padStart(2, '0')}','owner',1,'resident')`);
  }
  db.exec("UPDATE tendrils SET reserved=300000000 WHERE id='p00000000001'");
  assert.equal(queryOne(db, "SELECT COUNT(*) AS n FROM tendrils WHERE owner_account='owner' AND lifetime='resident'")?.n, 27);
  db.exec("DELETE FROM tendrils WHERE id='p00000000001'");
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM custom_domains')?.n, 0);
  assert.equal(queryOne(db, 'SELECT COUNT(*) AS n FROM page_subdomains')?.n, 0);
});

test('every way a page gives up an address records who had it', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  applyMigrations(db);
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('ann',1,'ann@example.test'),('bea',1,'bea@example.test')");
  db.exec("INSERT INTO tendrils(id,owner_account,created_at) VALUES('p1','ann',1),('p2','ann',1),('p3','ann',1)");
  const bind = (name: string, page: string, account = 'ann'): void => {
    db.prepare('INSERT INTO page_subdomains(subdomain,account_id,tendril_id,created_at,updated_at) VALUES(?,?,?,1,1)').run(name, account, page);
  };
  const domain = (host: string, page: string, verified: number | null): void => {
    db.prepare("INSERT INTO custom_domains(hostname,account_id,tendril_id,status,created_at,verified_at,updated_at) VALUES(?,'ann',?,'pending',1,?,1)").run(host, page, verified);
  };
  const last = (name: string): Array<unknown> | undefined => {
    const row = queryOne(db, 'SELECT account_id,page_id FROM released_names WHERE name=?', name);
    return row ? [row.account_id, row.page_id] : undefined;
  };

  bind('cleared', 'p1');
  assert.equal(last('cleared'), undefined, 'a name in use has no row');
  db.exec("DELETE FROM page_subdomains WHERE tendril_id='p1'");
  assert.deepEqual(last('cleared'), ['ann', 'p1']);
  bind('before', 'p1');
  db.exec("UPDATE page_subdomains SET subdomain='after' WHERE tendril_id='p1'");
  assert.deepEqual([last('before'), last('after')], [['ann', 'p1'], undefined]);
  // `after` moves onto p2, whose own name goes
  bind('pushed-out', 'p2');
  db.exec("UPDATE OR REPLACE page_subdomains SET tendril_id='p2' WHERE subdomain='after'");
  assert.deepEqual([last('pushed-out'), last('after')], [['ann', 'p2'], undefined]);
  // Only a verified domain was ever this page's address
  domain('app.example.test', 'p1', 1);
  domain('typed.example.test', 'p2', null);
  db.exec('DELETE FROM custom_domains');
  assert.deepEqual([last('app.example.test'), last('typed.example.test')], [['ann', 'p1'], undefined]);
  // A page that changes owner keeps its names, which are then the new owner's
  domain('kept.example.test', 'p2', 1);
  db.exec("UPDATE tendrils SET owner_account='bea' WHERE id='p2'");
  assert.deepEqual([
    queryOne(db, "SELECT account_id FROM page_subdomains WHERE tendril_id='p2'")?.account_id,
    queryOne(db, "SELECT account_id FROM custom_domains WHERE tendril_id='p2'")?.account_id,
    last('after'),
  ], ['bea', 'bea', undefined]);
  db.exec("DELETE FROM tendrils WHERE id='p2'");
  assert.deepEqual([last('after'), last('kept.example.test'), last('p2')], [['bea', 'p2'], ['bea', 'p2'], ['bea', 'p2']]);
  // A deleted account's names stay recorded, with nobody to have them back
  bind('orphaned', 'p3');
  domain('orphaned.example.test', 'p3', 1);
  db.exec("DELETE FROM accounts WHERE id='ann'");
  assert.deepEqual([last('orphaned'), last('orphaned.example.test'), last('cleared')], [[null, 'p3'], [null, 'p3'], [null, 'p1']]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a recorded account migration is never edited: production does not run it again', () => {
  const { sha256 } = JSON.parse(readFileSync(new URL('../compat/account-migrations.json', import.meta.url), 'utf8')) as { sha256: Record<string, string> };
  // A new migration is recorded in the same change; a recorded one is left alone and a new one added
  assert.deepEqual(
    Object.fromEntries(
      MIGRATIONS.map((name) => [name, createHash('sha256').update(readFileSync(new URL('../../server/migrations/' + name, import.meta.url))).digest('hex')]),
    ),
    sha256,
  );
});
