import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const migration = name => readFileSync(new URL(`../../server/migrations/${name}.sql`, import.meta.url), 'utf8');

for (const length of [64, 2432, 2368]) {
  test(`D1 accepts ML-KEM agents and preserves ${length}-character keys and their references`, () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(migration('0001_accounts'));
      db.exec(migration('0002_agents').replace('length(wrap_key) = 2368', `length(wrap_key) = ${length}`));
      db.exec(migration('0003_broadcasts'));
      db.exec(migration('0006_oauth_connections_and_groups'));
      db.exec(`
        INSERT INTO accounts (id, created_at) VALUES ('owner', 1);
        INSERT INTO tendrils (id, owner_account, created_at) VALUES ('page', 'owner', 1);
      `);
      const createAgent = key => db.prepare(`INSERT INTO agents (id, account_id, handle, token_hash, public_key, wrap_key, created_at)
        VALUES (?, 'owner', ?, ?, 'signing-key', ?, 1)`).run('ag_' + key.id, key.id, key.id, key.wrap);
      const priorKey = 'a'.repeat(length);
      createAgent({ id: 'existing', wrap: priorKey });
      db.exec(`
        INSERT INTO agent_grants (agent_id, page_id, scopes, granted_at, granted_by) VALUES ('ag_existing', 'page', '["admin"]', 1, 'owner');
        INSERT INTO agent_versions (agent_id, core_version, updated_at) VALUES ('ag_existing', 'previous', 1);
        INSERT INTO outbound_oauth_states (hash, connection_id, account_id, provider, tier, agent_id, verifier, created_at, expires_at)
          VALUES ('challenge', 'connection', 'owner', 'provider', 'agent-held', 'ag_existing', 'verifier', 1, 2);
        INSERT INTO outbound_connections (id, account_id, provider, tier, agent_id, created_at, updated_at)
          VALUES ('connection', 'owner', 'provider', 'agent-held', 'ag_existing', 1, 1);
        INSERT INTO outbound_page_grants (connection_id, page_id, granted_by, granted_at) VALUES ('connection', 'page', 'owner', 1);
      `);

      db.exec(migration('0023_agent_mlkem_wrap_keys'));
      db.exec(migration('0024_require_mlkem_agent_keys'));
      const currentKey = 'b'.repeat(2368);
      createAgent({ id: 'new', wrap: currentKey });
      assert.deepEqual(db.prepare('SELECT wrap_key FROM agents ORDER BY id').all().map(row => row.wrap_key), [priorKey, currentKey]);
      for (const table of ['agent_grants', 'agent_versions', 'outbound_oauth_states', 'outbound_connections']) {
        assert.equal(db.prepare(`SELECT agent_id FROM ${table}`).get().agent_id, 'ag_existing');
      }
      assert.equal(db.prepare('SELECT connection_id FROM outbound_page_grants').get().connection_id, 'connection');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.throws(() => createAgent({ id: 'invalid', wrap: '' }), /invalid agents\.wrap_key length/);
      for (const obsoleteLength of [64, 2432]) {
        assert.throws(() => createAgent({ id: 'legacy', wrap: 'b'.repeat(obsoleteLength) }), /invalid agents\.wrap_key length/);
      }
      assert.throws(() => db.exec("UPDATE agents SET wrap_key = 'short' WHERE id = 'ag_existing'"), /invalid agents\.wrap_key length/);
      db.exec("UPDATE agents SET wrap_key = wrap_key, bio = 'Updated' WHERE id = 'ag_existing'");
      db.prepare("UPDATE agents SET wrap_key = ? WHERE id = 'ag_existing'").run(currentKey);
      assert.equal(db.prepare("SELECT wrap_key FROM agents WHERE id = 'ag_existing'").get().wrap_key, currentKey);
    } finally {
      db.close();
    }
  });
}
