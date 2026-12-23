import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
// Every account migration in order, as deploys apply them (`wrangler d1 migrations apply`).
const MIGRATIONS = readdirSync(new URL('../../server/migrations/', import.meta.url)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();

test('the fresh account baseline enforces reservations and account limits atomically', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(readFileSync(new URL('../../server/migrations/0001_accounts.sql', import.meta.url), 'utf8'));
  assert.deepEqual({ ...db.prepare('SELECT mode,reserved FROM service_state').get() }, { mode: 'creation_paused', reserved: 0 });
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('owner',1,'owner@example.test')");
  db.exec("INSERT INTO tendrils(id,owner_account,created_at) VALUES('page','owner',1)");
  db.exec("UPDATE tendrils SET reserved=1024 WHERE id='page'");
  assert.equal(db.prepare("SELECT reserved FROM accounts WHERE id='owner'").get().reserved, 1024);
  assert.equal(db.prepare('SELECT reserved FROM service_state').get().reserved, 1024);
  assert.throws(() => db.exec("UPDATE tendrils SET reserved=209715201 WHERE id='page'"), /account_full/);
  assert.equal(db.prepare("SELECT reserved FROM tendrils WHERE id='page'").get().reserved, 1024);
  assert.equal(db.prepare('SELECT reserved FROM service_state').get().reserved, 1024);
  db.exec("UPDATE accounts SET suspended_at=100 WHERE id='owner'");
  assert.equal(db.prepare("SELECT action FROM suspension_queue WHERE tendril_id='page'").get().action, 'disable');
  db.exec("DELETE FROM tendrils WHERE id='page'");
  assert.equal(db.prepare("SELECT reserved FROM accounts WHERE id='owner'").get().reserved, 0);
  assert.equal(db.prepare('SELECT reserved FROM service_state').get().reserved, 0);
});

test('the account schema holds OAuth, assistant and agent tables, and agent rows cascade with their account and page', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of MIGRATIONS)
    db.exec(readFileSync(new URL('../../server/migrations/' + file, import.meta.url), 'utf8'));
  for (const table of ['integration_oauth_access', 'integration_oauth_codes', 'integration_oauth_refresh',
    'integration_oauth_grants', 'integration_oauth_intents', 'mcp_connections', 'agents', 'agent_grants', 'agent_join_codes', 'agent_access_requests', 'agent_actions',
    'system_broadcasts', 'broadcast_keys', 'agent_versions', 'page_versions',
    'subscriptions', 'billing_events', 'usage_periods',
    'premium_grants', 'service_usage_daily', 'service_inventory_daily',
    'oauth_custom_providers', 'outbound_oauth_states', 'outbound_connections', 'outbound_page_grants', 'identity_groups', 'page_group_rules', 'page_org_members', 'released_names']) {
    assert.equal(db.prepare('SELECT name FROM sqlite_master WHERE type=? AND name=?').get('table', table)?.name, table);
  }
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'account_setup%'").get(), undefined);
  // The host relay's leases and caps, the pre-claim intents and the control mirror revision are gone (0043)
  for (const gone of ['active_relay_leases', 'claim_intents'])
    assert.equal(db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(gone), undefined);
  const columns = (table) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => row.name);
  for (const column of ['relay_ms_cap', 'relay_concurrent_cap']) assert.ok(!columns('accounts').includes(column), column);
  assert.ok(!columns('tendrils').includes('control_mirror_revision'));
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('owner',1,'owner@example.test')");
  db.exec("INSERT INTO tendrils(id,owner_account,created_at) VALUES('aaaaaaaaaaaa','owner',1)");
  const signingKey = 'cd'.repeat(1952), wrapKey = 'ab'.repeat(1184);
  db.prepare("INSERT INTO agents(id,account_id,handle,bio,token_hash,public_key,wrap_key,created_at) VALUES('ag_one','owner','maintainer','Keeps notes','hash-1',?,?,1)").run(signingKey, wrapKey);
  assert.throws(() => db.prepare("INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,created_at) VALUES('ag_two','owner','Maintainer','hash-2',?,?,1)").run(signingKey, wrapKey), /UNIQUE/);
  assert.throws(() => db.prepare("INSERT INTO agents(id,handle,token_hash,public_key,wrap_key,created_at) VALUES('ag_three','orphan','hash-3',?,?,1)").run(signingKey, wrapKey), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,created_at) VALUES('ag_short','owner','short-wrap','hash-4',?,?,1)").run(signingKey, 'ab'.repeat(32)), /invalid agents\.wrap_key length/);
  db.exec("INSERT INTO agent_grants(agent_id,page_id,scopes,granted_at,granted_by) VALUES('ag_one','aaaaaaaaaaaa','[]',1,'creator')");
  db.exec("INSERT INTO agent_join_codes(code_hash,account_id,scopes,expires_at,page_id,sponsored) VALUES('page-code','owner','[]',2,'aaaaaaaaaaaa',0)");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_join_codes WHERE page_id='aaaaaaaaaaaa'").get().n, 1);
  db.exec("DELETE FROM tendrils WHERE id='aaaaaaaaaaaa'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_grants').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_join_codes WHERE page_id='aaaaaaaaaaaa'").get().n, 0);
  db.exec("INSERT INTO agent_join_codes(code_hash,account_id,scopes,expires_at) VALUES('code','owner','[]',2)");
  db.exec("DELETE FROM accounts WHERE id='owner'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agents').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_join_codes').get().n, 0);
});

test('configurable account limits default to production caps and allow unlimited NULL caps for localhost', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of MIGRATIONS)
    db.exec(readFileSync(new URL('../../server/migrations/' + file, import.meta.url), 'utf8'));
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
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM custom_domains").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM page_subdomains").get().n, 1);
  // Setting NULL removes caps (localhost dev mode).
  db.exec("UPDATE service_state SET account_page_cap=NULL, account_resident_cap=NULL, account_storage_cap=NULL WHERE id=1");
  for (let i = 24; i <= 28; i++) {
    db.exec(`INSERT INTO tendrils(id,owner_account,created_at,lifetime) VALUES('p000000000${String(i).padStart(2, '0')}','owner',1,'resident')`);
  }
  db.exec("UPDATE tendrils SET reserved=300000000 WHERE id='p00000000001'");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tendrils WHERE owner_account='owner' AND lifetime='resident'").get().n, 27);
  db.exec("DELETE FROM tendrils WHERE id='p00000000001'");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM custom_domains").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM page_subdomains").get().n, 0);
});

test('account migrations are append-only, and one that takes something away says which release stopped using it', () => {
  const record = JSON.parse(readFileSync(new URL('../compat/account-migrations.json', import.meta.url), 'utf8')), recorded = Object.keys(record.sha256);
  const digest = name => createHash('sha256').update(readFileSync(new URL('../../server/migrations/' + name, import.meta.url))).digest('hex');
  assert.deepEqual(recorded.filter(name => !MIGRATIONS.includes(name)), [], 'a recorded migration was removed or renamed');
  for (const name of recorded) assert.equal(digest(name), record.sha256[name], `${name} was edited; add a new migration instead`);
  assert.deepEqual(MIGRATIONS.filter(name => !recorded.includes(name)).map(name => `"${name}": "${digest(name)}"`), [], 'record new migrations in scripts/compat/account-migrations.json');
  assert.deepEqual(recorded, [...recorded].sort());
  for (const [name, why] of Object.entries(record.dropped)) assert.ok(typeof why === 'string' && why.length > 20, `${name} says why it may go`);
});

test('every way a page gives up an address records who had it', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of MIGRATIONS) db.exec(readFileSync(new URL('../../server/migrations/' + file, import.meta.url), 'utf8'));
  db.exec("INSERT INTO accounts(id,created_at,email) VALUES('ann',1,'ann@example.test'),('bea',1,'bea@example.test')");
  db.exec("INSERT INTO tendrils(id,owner_account,created_at) VALUES('p1','ann',1),('p2','ann',1),('p3','ann',1)");
  const bind = (name, page, account = 'ann') => db.prepare('INSERT INTO page_subdomains(subdomain,account_id,tendril_id,created_at,updated_at) VALUES(?,?,?,1,1)').run(name, account, page);
  const domain = (host, page, verified) => db.prepare("INSERT INTO custom_domains(hostname,account_id,tendril_id,status,created_at,verified_at,updated_at) VALUES(?,'ann',?,'pending',1,?,1)").run(host, page, verified);
  const last = name => { const row = db.prepare('SELECT account_id,page_id FROM released_names WHERE name=?').get(name); return row && [row.account_id, row.page_id]; };

  bind('cleared', 'p1'); assert.equal(last('cleared'), undefined, 'a name in use has no row');
  db.exec("DELETE FROM page_subdomains WHERE tendril_id='p1'"); assert.deepEqual(last('cleared'), ['ann', 'p1']);
  bind('before', 'p1'); db.exec("UPDATE page_subdomains SET subdomain='after' WHERE tendril_id='p1'");
  assert.deepEqual([last('before'), last('after')], [['ann', 'p1'], undefined]);
  // `after` moves onto p2, whose own name goes
  bind('pushed-out', 'p2'); db.exec("UPDATE OR REPLACE page_subdomains SET tendril_id='p2' WHERE subdomain='after'");
  assert.deepEqual([last('pushed-out'), last('after')], [['ann', 'p2'], undefined]);
  // Only a verified domain was ever this page's address
  domain('app.example.test', 'p1', 1); domain('typed.example.test', 'p2', null);
  db.exec('DELETE FROM custom_domains'); assert.deepEqual([last('app.example.test'), last('typed.example.test')], [['ann', 'p1'], undefined]);
  // A page that changes owner keeps its names, which are then the new owner's
  domain('kept.example.test', 'p2', 1); db.exec("UPDATE tendrils SET owner_account='bea' WHERE id='p2'");
  assert.deepEqual([db.prepare("SELECT account_id FROM page_subdomains WHERE tendril_id='p2'").get().account_id, db.prepare("SELECT account_id FROM custom_domains WHERE tendril_id='p2'").get().account_id, last('after')], ['bea', 'bea', undefined]);
  db.exec("DELETE FROM tendrils WHERE id='p2'"); assert.deepEqual([last('after'), last('kept.example.test'), last('p2')], [['bea', 'p2'], ['bea', 'p2'], ['bea', 'p2']]);
  // A deleted account's names stay recorded, with nobody to have them back
  bind('orphaned', 'p3'); domain('orphaned.example.test', 'p3', 1); db.exec("DELETE FROM accounts WHERE id='ann'");
  assert.deepEqual([last('orphaned'), last('orphaned.example.test'), last('cleared')], [[null, 'p3'], [null, 'p3'], [null, 'p1']]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
